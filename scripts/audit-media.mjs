import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

const { values } = parseArgs({
  options: {
    album: { type: 'string' },
    quarantine: { type: 'boolean', default: false },
  },
});

if (!mongoose.isObjectIdOrHexString(values.album)) {
  throw new Error('Pass --album with the attendee folder ObjectId.');
}
for (const name of ['MONGODB_URI', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) {
  if (!process.env[name]) throw new Error(`Missing ${name}.`);
}

const s3 = new S3Client({
  region: process.env.S3_REGION, credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
  }
});

async function inspect(document) {
  let state;
  let size;
  try {
    const result = await s3.send(new HeadObjectCommand({ Bucket: document.s3Bucket, Key: document.s3Key }));
    size = result.ContentLength;
    state = size === document.size ? 'present' : 'size-mismatch';
  } catch (error) {
    state = error.$metadata?.httpStatusCode === 404 ? 'missing' : 'unverified';
  }
  return {
    id: document._id, name: document.originalFileName, storedSize: document.size, actualSize: size, state,
  };
}

async function audit() {
  await mongoose.connect(process.env.MONGODB_URI);
  const media = mongoose.connection.collection('media');
  const quarantine = mongoose.connection.collection('media_quarantine');
  const totals = { present: 0, 'size-mismatch': 0, missing: 0, unverified: 0, quarantined: 0 };
  const cursor = media.find({ attendeeId: new mongoose.Types.ObjectId(values.album) }).sort({ _id: 1 });
  let batch = [];

  async function report(documents) {
    const results = await Promise.all(documents.map(inspect));
    for (const [index, item] of results.entries()) {
      totals[item.state]++;
      if (values.quarantine && item.state === 'missing') {
        const document = documents[index];
        const match = { _id: document._id, s3Bucket: document.s3Bucket, s3Key: document.s3Key, updatedAt: document.updatedAt };
        await mongoose.connection.transaction(async session => {
          const current = await media.findOne(match, { session });
          if (!current) return;
          await quarantine.updateOne({ _id: current._id }, {
            $setOnInsert: {
              ...current, quarantinedAt: new Date(), quarantineReason: 'Confirmed missing in S3',
            }
          }, { session, upsert: true });
          const { deletedCount } = await media.deleteOne(match, { session });
          if (deletedCount !== 1) throw new Error(`Album entry changed during reconciliation: ${current._id}`);
        });
        item.quarantined = !await media.findOne({ _id: document._id });
        if (item.quarantined) totals.quarantined++;
      }
      console.log(JSON.stringify(item));
    }
  }

  for await (const document of cursor) {
    batch.push(document);
    if (batch.length === 8) {
      await report(batch);
      batch = [];
    }
  }
  if (batch.length) await report(batch);
  console.error(JSON.stringify({ album: values.album, dryRun: !values.quarantine, ...totals }));
}

try {
  await audit();
} finally {
  await mongoose.disconnect();
}
