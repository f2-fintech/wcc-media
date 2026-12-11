import { isObjectIdOrHexString } from 'mongoose';
import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/mongodb/connect';
import Media from '@/models/Media';
import { requireAdminAuth } from '@/lib/auth/auth';
import { removeStoredMedia } from '@/lib/media/delete';

export async function POST(request: NextRequest) {
  const auth = await requireAdminAuth(request);
  if (auth instanceof NextResponse) return auth;

  try {
    const { ids } = await request.json();
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50
      || !ids.every(id => typeof id === 'string' && isObjectIdOrHexString(id))) {
      return NextResponse.json({ error: 'Select up to 50 valid media items per request.' }, { status: 400 });
    }
    await connectDB();
    const items = await Media.find({ _id: { $in: ids } }).lean();
    const byId = new Map(items.map(item => [String(item._id), item]));
    const uniqueIds = [...new Set<string>(ids)];
    const failedIds: string[] = [];

    for (let offset = 0; offset < uniqueIds.length; offset += 5) {
      await Promise.all(uniqueIds.slice(offset, offset + 5).map(async id => {
        const item = byId.get(id);
        if (!item) return;
        try {
          await removeStoredMedia(item);
          await Media.deleteOne({ _id: id });
        } catch (error) {
          console.error('Media removal failed', id, error);
          failedIds.push(id);
        }
      }));
    }
    return NextResponse.json({ deleted: uniqueIds.length - failedIds.length, failedIds });
  } catch (error) {
    console.error('POST /api/media/bulk-delete', error);
    return NextResponse.json({ error: 'Failed to delete selected media.' }, { status: 500 });
  }
}
