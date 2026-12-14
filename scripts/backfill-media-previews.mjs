import { execFile } from 'node:child_process';
import { promisify, parseArgs } from 'node:util';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import mongoose from 'mongoose';
import sharp from 'sharp';

const exec = promisify(execFile);
const { values } = parseArgs({
  options: {
    event: { type: 'string' },
    type: { type: 'string' },
    limit: { type: 'string' },
    'first-edition': { type: 'boolean' },
  },
});
if (!values.event || (values.type && !['photo', 'video'].includes(values.type))) {
  throw new Error('Provide --event EVENT_SLUG and, optionally, --type photo|video.');
}
const limit = values.limit === undefined ? Infinity : Number(values.limit);
if (values.limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
  throw new Error('--limit must be a positive integer.');
}
const { MONGODB_URI, S3_REGION, S3_BUCKET_NAME, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = process.env;
if (!MONGODB_URI || !S3_REGION) throw new Error('Configure MONGODB_URI and S3_REGION before running.');
const dbClient = new mongoose.mongo.MongoClient(MONGODB_URI, { maxPoolSize: 2, serverSelectionTimeoutMS: 10_000 });
const s3 = new S3Client({
  region: S3_REGION,
  credentials: S3_ACCESS_KEY_ID && S3_SECRET_ACCESS_KEY
    ? { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY }
    : undefined,
});
const imageLimit = 50 * 1024 * 1024;
sharp.concurrency(2);

function variantKeys(key, video) {
  const prefix = `whitecoat-previews/v1/${key}`;
  return video
    ? [[`${prefix}/grid.webp`, 640, 78]]
    : [[`${prefix}/grid.webp`, 640, 78], [`${prefix}/preview.webp`, 1600, 83]];
}

async function absent(bucket, key) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return false;
  } catch (error) {
    const status = error.$metadata?.httpStatusCode;
    if (status === 404 || status === 403) return true;
    throw error;
  }
}

async function uploadVariant(bucket, key, buffer) {
  try {
    await s3.send(new PutObjectCommand({
      Bucket: bucket, Key: key, Body: buffer, IfNoneMatch: '*',
      ContentType: 'image/webp', CacheControl: 'private, max-age=3600',
    }));
  } catch (error) {
    if (error.$metadata?.httpStatusCode !== 412) throw error;
  }
}

async function frame(bucket, key, video) {
  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 180 });
  const attempts = video ? ['0.25', '0'] : ['0'];
  for (const offset of attempts) {
    try {
      const { stdout } = await exec(process.env.MEDIA_FFMPEG_PATH || 'ffmpeg', [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-rw_timeout', '15000000', '-threads', '1',
        '-ss', offset, '-i', url, '-an', '-sn', '-frames:v', '1',
        '-vf', video ? 'scale=640:640:force_original_aspect_ratio=decrease' : 'scale=1600:1600:force_original_aspect_ratio=decrease',
        '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
      ], { encoding: 'buffer', timeout: 50_000, maxBuffer: 12 * 1024 * 1024, windowsHide: true });
      if (stdout.length) return stdout;
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('FFmpeg is required to create video posters.');
      // The command includes a signed URL. Keep it out of error output.
    }
  }
  throw new Error(video ? 'Could not extract a video frame.' : 'Could not decode the original photo.');
}

async function generate(item) {
  const key = item.s3Key;
  const bucket = item.s3Bucket || S3_BUCKET_NAME;
  if (typeof key !== 'string' || !key.startsWith('event-pics/') || !key.includes('/media/') || !bucket) {
    throw new Error('Unsupported original object key.');
  }
  const video = item.type === 'video';
  const variants = variantKeys(key, video);
  const missing = await Promise.all(variants.map(([variant]) => absent(bucket, variant)));
  if (!missing.some(Boolean)) return false;

  let source;
  if (video) {
    source = await frame(bucket, key, true);
  } else {
    const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if ((response.ContentLength ?? Infinity) > imageLimit) {
      response.Body?.destroy();
      throw new Error('Original photo exceeds the processing limit.');
    }
    const bytes = new Uint8Array(await response.Body.transformToByteArray());
    try {
      source = await sharp(bytes, { limitInputPixels: 80_000_000 }).autoOrient()
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    } catch (error) {
      if (error instanceof Error && /pixel limit/i.test(error.message)) throw error;
      source = await frame(bucket, key, false);
    }
  }

  for (const [index, [variant, size, quality]] of variants.entries()) {
    if (!missing[index]) continue;
    const data = await sharp(source).resize(size, size, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality }).toBuffer();
    await uploadVariant(bucket, variant, data);
  }
  return true;
}

await dbClient.connect();
try {
  const db = dbClient.db();
  const event = await db.collection('events').findOne({ slug: values.event }, { projection: { _id: 1 } });
  if (!event) throw new Error('Event was not found.');
  const editions = await db.collection('editions').find({ eventId: event._id, status: 'active' })
    .project({ _id: 1, name: 1 }).sort({ order: 1, createdAt: -1 }).toArray();
  if (values['first-edition'] && !editions.length) throw new Error('Event has no active edition.');
  const scopes = values['first-edition']
    ? editions.slice(0, 1)
    : [...editions, { _id: { $nin: editions.map(edition => edition._id) }, name: 'Other editions' }];
  const counts = { examined: 0, generated: 0, existing: 0, failed: 0 };
  for (const edition of scopes) {
    const scope = {
      eventId: event._id, editionId: edition._id,
      type: values.type || { $in: ['photo', 'video'] },
    };
    const cursor = db.collection('media').find(scope, { projection: { s3Key: 1, s3Bucket: 1, type: 1 } })
      .sort({ createdAt: -1, _id: -1 });
    console.log(JSON.stringify({ edition: edition.name, matching: await db.collection('media').countDocuments(scope) }));
    const batch = [];
    try {
      for await (const media of cursor) {
        if (counts.examined >= limit) break;
        counts.examined++;
        batch.push(generate(media).then(generated => {
          counts[generated ? 'generated' : 'existing']++;
        }).catch(error => {
          counts.failed++;
          console.error(JSON.stringify({
            mediaId: String(media._id),
            error: error.$metadata?.httpStatusCode ?? error.name ?? 'PreviewError',
          }));
        }));
        if (batch.length === 8) {
          await Promise.all(batch.splice(0));
          if (counts.examined % 32 === 0) console.log(JSON.stringify(counts));
          if (counts.failed >= 8 && counts.generated === 0 && counts.existing === 0) {
            throw new Error('The first preview operations failed. Check the S3 read and preview-write permissions.');
          }
        }
      }
      await Promise.all(batch);
    } finally {
      await cursor.close();
    }
    if (counts.examined >= limit) break;
  }
  console.log(JSON.stringify(counts));
  if (counts.failed) process.exitCode = 1;
} finally {
  await dbClient.close();
  s3.destroy();
}
