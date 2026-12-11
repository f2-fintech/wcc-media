import { isObjectIdOrHexString } from 'mongoose';
import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/mongodb/connect';
import { getAttachmentUrl, getPresignedDownloadUrl } from '@/lib/s3/s3.service';
import Attendee from '@/models/Attendee';
import Event from '@/models/Event';
import Media from '@/models/Media';

const noStore = { 'Cache-Control': 'private, no-store' };

async function getLink(mediaId: unknown, pin: unknown, inline: boolean) {
  if (!isObjectIdOrHexString(mediaId)) {
    return NextResponse.json({ error: 'Invalid media ID.' }, { status: 400 });
  }

  await connectDB();
  const media = await Media.findById(mediaId).lean();
  if (!media) return NextResponse.json({ error: 'Media not found.' }, { status: 404 });
  const [album, event] = await Promise.all([
    Attendee.findOne({ _id: media.attendeeId, eventId: media.eventId }).select('downloadPin').lean(),
    Event.exists({ _id: media.eventId, active: true }),
  ]);
  if (!album || !event) return NextResponse.json({ error: 'Media not found.' }, { status: 404 });
  if (album.downloadPin && album.downloadPin !== pin) {
    return NextResponse.json({ error: 'Enter the album PIN.', pinRequired: true }, { status: 401, headers: noStore });
  }

  const url = inline
    ? await getPresignedDownloadUrl(media.s3Key, 300, media.s3Bucket)
    : await getAttachmentUrl(media.s3Key, media.s3Bucket, media.originalFileName || 'download');
  return url;
}

export async function GET(request: NextRequest) {
  try {
    const result = await getLink(request.nextUrl.searchParams.get('mediaId'), undefined, false);
    if (typeof result !== 'string') return result;
    return NextResponse.redirect(result, { status: 302, headers: noStore });
  } catch (error) {
    console.error('GET /api/public/gallery/download', error);
    return NextResponse.json({ error: 'Could not prepare download.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const { mediaId, pin, inline } = await request.json();
    const result = await getLink(mediaId, pin, inline === true);
    if (typeof result !== 'string') return result;
    return NextResponse.json({ url: result }, { headers: noStore });
  } catch (error) {
    console.error('POST /api/public/gallery/download', error);
    return NextResponse.json({ error: 'Could not prepare download.' }, { status: 500 });
  }
}
