// Package the same app for managed Sites hosting: Worker + static assets + D1.
// The regular `npm run build` remains a Cloudflare Pages build.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hosting = JSON.parse(await readFile(resolve(app, '.openai/hosting.json'), 'utf8'));
if (!hosting.project_id || hosting.d1 !== 'DB' || hosting.static) throw new Error('Expected a Worker Site with a DB binding.');

execFileSync(process.execPath, [resolve(app, 'scripts/build.mjs')], { cwd: app, stdio: 'inherit' });
const dist = resolve(app, 'dist');
const stage = resolve(app, '.cache/sites-assets');
await mkdir(dirname(stage), { recursive: true });
await rm(stage, { recursive: true, force: true });
await rename(dist, stage);
await mkdir(resolve(dist, 'server'), { recursive: true });
await rename(stage, resolve(dist, 'client'));

const api = await readFile(resolve(app, 'server/api.js'), 'utf8');
if (!api.includes('export async function handleApi')) throw new Error('API entry point changed; review the Worker build.');
const worker = api.replace('export async function handleApi', 'async function handleApi') + `
export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname.startsWith('/api/')) return handleApi(request, env);
    return env.ASSETS.fetch(request);
  }
};
`;
await writeFile(resolve(dist, 'server/index.js'), worker);
execFileSync(process.execPath, ['--check', resolve(dist, 'server/index.js')], { stdio: 'inherit' });
await writeFile(resolve(dist, 'server/wrangler.json'), JSON.stringify({
  name: 'songdna-listen', main: 'index.js', compatibility_date: '2026-12-06',
  compatibility_flags: [],
  assets: { directory: '../client', binding: 'ASSETS', not_found_handling: '404-page' },
  d1_databases: [{ binding: 'DB', database_name: 'site-creator-d1', database_id: '00000000-0000-4000-8000-000000000000' }],
}, null, 2));
await mkdir(resolve(dist, '.openai'), { recursive: true });
await writeFile(resolve(dist, '.openai/hosting.json'), JSON.stringify(hosting, null, 2));
await cp(resolve(app, 'drizzle'), resolve(dist, '.openai/drizzle'), { recursive: true });
console.log('Sites build ready: Worker API, original static assets, and a managed D1 migration.');
