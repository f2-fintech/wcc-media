import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/mongodb/connect';
import { requireAdminAuth } from '@/lib/auth/auth';
import { PART_SIZE, PART_URL_WINDOW, UPLOAD_WINDOW, type UploadResult } from '@/lib/uploads/protocol';
import { finishUpload, signParts, validUploadId } from '@/lib/uploads/sessions';
import UploadSession from '@/models/UploadSession';

export async function POST(request: NextRequest) {
  const admin = await requireAdminAuth(request);
  if (admin instanceof NextResponse) return admin;

  try {
    const body = await request.json();
    await connectDB();
    const active = { adminId: admin.adminId, expiresAt: { $gt: new Date() } };

    if (body.action === 'complete' && Array.isArray(body.ids) && body.ids.length > 0
      && body.ids.length <= UPLOAD_WINDOW && body.ids.every(validUploadId)) {
      const ids = [...new Set<string>(body.ids)];
      const sessions = await UploadSession.find({ ...active, _id: { $in: ids } }).lean();
      const results = await Promise.all(ids.map(async (id): Promise<UploadResult> => {
        const session = sessions.find(item => item._id === id);
        if (!session) return { id, error: 'Upload session expired or is unavailable.' };
        try {
          return await finishUpload(session);
        } catch (error) {
          console.error('Failed to confirm upload', id, error);
          return { id, error: 'Could not confirm this file in S3. Retry to recover it.' };
        }
      }));
      return NextResponse.json({ results });
    }

    if (body.action === 'parts' && validUploadId(body.id) && Array.isArray(body.numbers)
      && body.numbers.length > 0 && body.numbers.length <= PART_URL_WINDOW) {
      const session = await UploadSession.findOne({ ...active, _id: body.id }).lean();
      if (!session?.multipartId || session.completedAt) {
        return NextResponse.json({ error: 'Multipart session is unavailable. Retry this file.' }, { status: 409 });
      }
      const count = Math.ceil(session.size / PART_SIZE);
      if (body.numbers.every((number: number) => Number.isInteger(number) && number >= 1 && number <= count)) {
        return NextResponse.json({ parts: await signParts(session, [...new Set<number>(body.numbers)]) });
      }
    }

    return NextResponse.json({ error: 'Invalid upload session request.' }, { status: 400 });
  } catch (error) {
    console.error('POST /api/uploads/session', error);
    return NextResponse.json({ error: 'Could not update upload session.' }, { status: 500 });
  }
}
