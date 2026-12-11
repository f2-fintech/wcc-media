import { isObjectIdOrHexString } from 'mongoose';
import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/mongodb/connect';
import { requireAdminAuth } from '@/lib/auth/auth';
import { BUCKET_NAME, buildMediaKey } from '@/lib/s3/s3.service';
import { uploadFormat, UPLOAD_WINDOW, type UploadResult } from '@/lib/uploads/protocol';
import { prepareUpload, reserveMediaId, sessionExpiry, validUploadId } from '@/lib/uploads/sessions';
import Attendee from '@/models/Attendee';
import UploadSession from '@/models/UploadSession';

export async function POST(request: NextRequest) {
  const admin = await requireAdminAuth(request);
  if (admin instanceof NextResponse) return admin;

  try {
    const { eventId, editionId, attendeeId, files } = await request.json();
    if (![eventId, editionId, attendeeId].every(isObjectIdOrHexString)
      || !Array.isArray(files) || !files.length || files.length > UPLOAD_WINDOW) {
      return NextResponse.json({ error: 'Invalid upload batch or folder.' }, { status: 400 });
    }

    await connectDB();
    const folder = await Attendee.exists({ _id: attendeeId, eventId, editionId });
    if (!folder) return NextResponse.json({ error: 'Folder is not in the selected event and edition.' }, { status: 404 });

    const results = await Promise.all(files.map(async (file): Promise<UploadResult> => {
      const id = typeof file?.id === 'string' ? file.id : '';
      const name = file?.name;
      if (!validUploadId(id) || typeof name !== 'string' || !name.trim() || name.length > 255
        || typeof file.type !== 'string') return { id, error: 'Invalid file details.' };
      const format = uploadFormat(name, file.type, file.size);
      if ('error' in format) return { id, error: format.error };

      try {
        const mediaId = reserveMediaId();
        const key = buildMediaKey(eventId, editionId, attendeeId, format.type === 'photo' ? 'photos' : 'videos',
          format.extension ? `${mediaId}.${format.extension}` : mediaId.toString());
        // A single indexed upsert reserves the identity. No gallery record is created here.
        const session = await UploadSession.findOneAndUpdate(
          { _id: id },
          { $setOnInsert: {
            adminId: admin.adminId, mediaId, eventId, editionId, attendeeId,
            type: format.type, name, mimeType: format.mimeType, size: file.size,
            key, bucket: BUCKET_NAME, expiresAt: sessionExpiry(),
          } },
          { upsert: true, returnDocument: 'after' },
        ).lean();
        if (!session || session.adminId !== admin.adminId || session.attendeeId.toString() !== attendeeId
          || session.eventId.toString() !== eventId || session.editionId.toString() !== editionId
          || session.name !== name || session.size !== file.size || session.mimeType !== format.mimeType) {
          return { id, error: 'Upload session belongs to a different file or folder.' };
        }

        if (session.expiresAt.getTime() <= Date.now()) {
          return { id, error: 'Upload session expired. Remove this item and add it again.' };
        }
        return await prepareUpload(session, file.recover === true);
      } catch (error) {
        console.error('Failed to prepare upload', id, error);
        return { id, error: 'Could not prepare S3 upload. Retry this file.' };
      }
    }));

    return NextResponse.json({ results });
  } catch (error) {
    console.error('POST /api/uploads/presign', error);
    return NextResponse.json({ error: 'Could not prepare uploads.' }, { status: 500 });
  }
}
