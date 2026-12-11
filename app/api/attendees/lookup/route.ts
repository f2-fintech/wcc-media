import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/mongodb/connect';
import Attendee from '@/models/Attendee';
import Media from '@/models/Media';
import Event from '@/models/Event';
import { mediaAssets } from '@/lib/media/assets';
import { isObjectIdOrHexString, Types } from 'mongoose';

const pageSize = 36;

// POST /api/attendees/lookup - public endpoint for "My Photos"
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { name, eventSlug, filter, before } = body;

    if (typeof name !== 'string' || !name.trim() || name.length > 150 || typeof eventSlug !== 'string'
      || !eventSlug.trim() || (before !== undefined && (typeof before !== 'string' || before.length > 64))) {
      return NextResponse.json(
        { error: 'Name and eventSlug are required.' },
        { status: 400 }
      );
    }

    await connectDB();
    // Find the event by slug
    const event = await Event.findOne({ slug: eventSlug.toLowerCase().trim(), active: true });
    if (!event) {
      return NextResponse.json({ error: 'Event not found.' }, { status: 404 });
    }

    const trimmedName = name.trim();
    const escaped = trimmedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cleanCore = trimmedName.replace(/^dr\.?\s+/i, '').trim();
    const escapedCore = cleanCore ? cleanCore.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;

    // Search matching attendees under this event
    const searchConditions = [
      { name: { $regex: new RegExp(`^${escaped}$`, 'i') } },
      { name: { $regex: new RegExp(`\\b${escaped}\\b`, 'i') } },
      { name: { $regex: new RegExp(escaped, 'i') } },
    ];

    if (escapedCore) {
      searchConditions.push(
        { name: { $regex: new RegExp(`^dr\\.?\\s*${escapedCore}$`, 'i') } },
        { name: { $regex: new RegExp(escapedCore, 'i') } }
      );
    }

    const matchingAttendees = await Attendee.find({
      eventId: event._id,
      $or: searchConditions,
    }).select('name downloadPin').lean();

    if (!matchingAttendees || matchingAttendees.length === 0) {
      return NextResponse.json({ found: false, media: [] });
    }

    const attendeeIds = matchingAttendees.map((a) => a._id);
    const publicAlbums = new Set(matchingAttendees.filter(album => !album.downloadPin).map(album => String(album._id)));
    const primaryName = matchingAttendees[0].name;

    const scope = { eventId: event._id, attendeeId: { $in: attendeeIds } };
    const query = { ...scope, ...(filter === 'photo' || filter === 'video' ? { type: filter } : {}) };
    let cursor = {};
    if (typeof before === 'string' && before) {
      const [date, id] = before.split('|');
      const createdAt = new Date(date);
      if (!Number.isFinite(createdAt.getTime()) || !isObjectIdOrHexString(id)) {
        return NextResponse.json({ error: 'Invalid results cursor.' }, { status: 400 });
      }
      cursor = { $or: [{ createdAt: { $lt: createdAt } }, { createdAt, _id: { $lt: new Types.ObjectId(id) } }] };
    }
    const [rows, counts] = await Promise.all([
      Media.find({ ...query, ...cursor }).sort({ createdAt: -1, _id: -1 }).limit(pageSize + 1).lean(),
      before ? undefined : Media.aggregate<{ _id: 'photo' | 'video'; count: number }>([
        { $match: scope }, { $group: { _id: '$type', count: { $sum: 1 } } },
      ]),
    ]);
    const mediaItems = rows.slice(0, pageSize);
    const last = mediaItems.at(-1);

    // Generate presigned URLs for each item
    const mediaWithUrls = await Promise.all(
      mediaItems.map(async (item) => {
        return {
          _id: item._id,
          type: item.type,
          originalFileName: item.originalFileName,
          size: item.size,
          mimeType: item.mimeType,
          ...await mediaAssets(item, publicAlbums.has(String(item.attendeeId))),
          createdAt: item.createdAt,
        };
      })
    );

    return NextResponse.json({
      found: true,
      attendee: {
        name: primaryName,
        // Do not return email or internal IDs
      },
      media: mediaWithUrls,
      next: rows.length > pageSize && last ? `${last.createdAt.toISOString()}|${last._id}` : null,
      counts: counts && {
        photo: counts.find(count => count._id === 'photo')?.count ?? 0,
        video: counts.find(count => count._id === 'video')?.count ?? 0,
      },
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    console.error('POST /api/attendees/lookup error:', error);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
