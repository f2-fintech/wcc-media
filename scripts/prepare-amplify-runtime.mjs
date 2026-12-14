import { writeFileSync } from 'node:fs';

const required = ['MONGODB_URI', 'JWT_SECRET', 'S3_REGION', 'S3_BUCKET_NAME'];
const optional = ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'MEDIA_PREVIEWS_ENABLED', 'MEDIA_ARCHIVES_ENABLED'];
const missing = required.filter(name => !process.env[name]?.trim());
if (missing.length) {
  throw new Error(`Missing Amplify build variables: ${missing.join(', ')}`);
}

if (Boolean(process.env.S3_ACCESS_KEY_ID) !== Boolean(process.env.S3_SECRET_ACCESS_KEY)) {
  throw new Error('Set both S3 credential variables, or use the Amplify compute role.');
}

const lines = [...required, ...optional].flatMap(name => {
  const value = process.env[name];
  if (!value) return [];
  const quote = ["'", '"', '`'].find(character => !value.includes(character));
  if (!quote || /[\r\n]/.test(value)) {
    throw new Error(`Amplify variable ${name} cannot be represented as a single-line dotenv value.`);
  }
  return [`${name}=${quote}${value.replaceAll('$', '\\$')}${quote}`];
});

// Amplify makes this file available to the Next.js server at runtime.
writeFileSync('.env.production', `${lines.join('\n')}\n`, { mode: 0o600 });
