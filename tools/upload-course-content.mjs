// Uploads the course content (study-materials/**: lesson HTML files and PDFs)
// to the PRIVATE Supabase storage bucket "course-content", which the Study
// Portal reads from. Only accounts with the course can read that bucket
// (supabase/migrations/030_open_login_and_course_access.sql); the website no
// longer serves /study-materials publicly (netlify.toml).
//
// Run it after migration 030, and again whenever you add or change a lesson file:
//
//   PowerShell:  $env:SUPABASE_SERVICE_ROLE_KEY = "<service role key>"; node tools/upload-course-content.mjs
//   bash:        SUPABASE_SERVICE_ROLE_KEY=<service role key> node tools/upload-course-content.mjs
//
// Options:
//   --dry-run          list what would be uploaded, upload nothing
//   --only stage-5     upload only files under study-materials/stage-5
//
// The service role key is in Supabase: Project Settings > API keys. It bypasses
// all security rules: never commit it or put it in website code.
// Needs Node 18 or newer (built-in fetch).

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const SOURCE = join(ROOT, 'study-materials');
const BUCKET = 'course-content';
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://wcpsrxkgvlgvxlowusty.supabase.co').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};
const CONCURRENCY = 4;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const onlyIndex = args.indexOf('--only');
const only = onlyIndex !== -1 ? (args[onlyIndex + 1] || '').replace(/^\/+|\/+$/g, '') : '';

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (TYPES[extname(entry.name).toLowerCase()]) out.push(full);
  }
  return out;
}

async function upload(file) {
  const path = relative(SOURCE, file).split(sep).join('/');
  const body = await readFile(file);
  const url = `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path.split('/').map(encodeURIComponent).join('/')}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      apikey: KEY,
      Authorization: `Bearer ${KEY}`,
      'Content-Type': TYPES[extname(file).toLowerCase()],
      'x-upsert': 'true', // replace the file if it is already there
      'cache-control': 'max-age=300',
    },
    body,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`${path}: HTTP ${response.status} ${text.slice(0, 200)}`);
  }
  return path;
}

async function main() {
  if (!dryRun && !KEY) {
    console.error('Set SUPABASE_SERVICE_ROLE_KEY first (see the comment at the top of this file).');
    process.exit(1);
  }
  const start = only ? join(SOURCE, ...only.split('/')) : SOURCE;
  if (!(await stat(start).catch(() => null))) {
    console.error(`Not found: ${start}`);
    process.exit(1);
  }
  const files = await walk(start);
  console.log(`${files.length} files in ${relative(ROOT, start) || '.'}${dryRun ? ' (dry run)' : ''}`);
  if (dryRun) {
    files.forEach((f) => console.log('  ' + relative(SOURCE, f).split(sep).join('/')));
    return;
  }

  let done = 0;
  const failures = [];
  const queue = [...files];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) {
        const file = queue.shift();
        try {
          await upload(file);
          done += 1;
          if (done % 20 === 0 || done === files.length) console.log(`  uploaded ${done}/${files.length}`);
        } catch (err) {
          failures.push(err.message);
        }
      }
    })
  );

  console.log(`Done: ${done} uploaded, ${failures.length} failed.`);
  failures.forEach((f) => console.error('  FAILED ' + f));
  if (failures.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
