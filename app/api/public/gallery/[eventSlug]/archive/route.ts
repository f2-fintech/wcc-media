import { createHmac } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { isObjectIdOrHexString } from 'mongoose';
import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/mongodb/connect';
import s3, { BUCKET_NAME, getAttachmentUrl, getPresignedDownloadUrl } from '@/lib/s3/s3.service';
import Attendee from '@/models/Attendee';
import Event from '@/models/Event';
import Media from '@/models/Media';

const noStore = { 'Cache-Control': 'private, no-store' };
const maxBrowserBytes = 64 * 1024 * 1024;
const maxBrowserFiles = 100;

function json(data: object, status = 200) {
  return NextResponse.json(data, { status, headers: noStore });
}

function jobKey(eventId: string, id: string) {
  return `whitecoat-jobs/archive/${eventId}/${id}`;
}

async function writeOnce(key: string, value: object) {
  try {
    await s3.send(new PutObjectCommand({
      Bucket: BUCKET_NAME, Key: key, ContentType: 'application/json',
      Body: JSON.stringify(value), IfNoneMatch: '*',
    }));
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'PreconditionFailed') throw error;
  }
}

type Context = { params: Promise<{ eventSlug: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  try {
    const { eventSlug } = await params;
    const { attendeeId, pin } = await request.json();
    if (!isObjectIdOrHexString(attendeeId)) return json({ error: 'Invalid album.' }, 400);

    await connectDB();
    const event = await Event.findOne({ slug: eventSlug.toLowerCase(), active: true }).select('_id').lean();
    if (!event) return json({ error: 'Event not found.' }, 404);
    const album = await Attendee.findOne({ _id: attendeeId, eventId: event._id }).lean();
    if (!album) return json({ error: 'Album not found.' }, 404);
    if (album.downloadPin && album.downloadPin !== pin) {
      return json({ error: pin ? 'Incorrect PIN.' : 'Enter the album PIN.', pinRequired: true }, 401);
    }

    const media = await Media.find({ attendeeId: album._id, eventId: event._id })
      .select('s3Bucket s3Key originalFileName size').sort({ _id: 1 }).lean();
    if (!media.length) return json({ error: 'This album has no files.' }, 404);

    const filename = `${album.name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'album'}_media.zip`;
    const files = media.map((item, index) => ({
      bucket: item.s3Bucket, key: item.s3Key, size: item.size,
      name: `${index + 1}_${item.originalFileName.replace(/[/\\\u0000-\u001f]/g, '_')}`,
    }));
    if (process.env.MEDIA_ARCHIVES_ENABLED !== '1') {
      if (files.length > maxBrowserFiles || files.some(file => !Number.isSafeInteger(file.size) || file.size <= 0)
        || files.reduce((total, file) => total + file.size, 0) > maxBrowserBytes) {
        return json({ error: 'This album needs the background ZIP worker. Individual downloads are available.' }, 503);
      }
      const originals = await Promise.all(files.map(async ({ bucket, key, name }) =>
        ({ name, url: await getPresignedDownloadUrl(key, 300, bucket) })));
      return json({ filename, files: originals });
    }

    const manifest = { filename, files };
    const hour = Math.floor(Date.now() / (24 * 3600_000));
    const id = createHmac('sha256', process.env.JWT_SECRET!).update(JSON.stringify([
      'archive-v1', event._id, album._id, album.downloadPin, hour, manifest,
    ])).digest('hex');
    const key = jobKey(event._id.toString(), id);
    // Only the immutable request object is routed to the archive worker.
    await writeOnce(`${key}/status.json`, { state: 'queued' });
    await writeOnce(`${key}/request.json`, manifest);
    return json({ id }, 202);
  } catch (error) {
    console.error('POST archive', error);
    return json({ error: 'Could not prepare album ZIP.' }, 500);
  }
}

export async function GET(request: NextRequest, { params }: Context) {
  try {
    const { eventSlug } = await params;
    const id = request.nextUrl.searchParams.get('id');
    if (!id || !/^[a-f0-9]{64}$/.test(id)) return json({ error: 'Invalid archive request.' }, 400);
    await connectDB();
    const event = await Event.findOne({ slug: eventSlug.toLowerCase(), active: true }).select('_id').lean();
    if (!event) return json({ error: 'Event not found.' }, 404);

    const key = jobKey(event._id.toString(), id);
    const result = await s3.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: `${key}/status.json` }));
    const status = JSON.parse(await result.Body!.transformToString());
    if (status.state === 'ready') {
      return json({ ...status, url: await getAttachmentUrl(`${key}/album.zip`, BUCKET_NAME, status.filename) });
    }
    return json(status);
  } catch (error) {
    console.error('GET archive', error);
    return json({ error: 'Archive status is unavailable.' }, 502);
  }
}
