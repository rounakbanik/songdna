import { cp, readFile, readdir, rm, mkdir, stat } from 'node:fs/promises';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(app, 'public');
const dist = resolve(app, 'dist');
const catalog = JSON.parse(await readFile(resolve(source, 'data/catalog.json'), 'utf8'));
if (!catalog.ready || catalog.tracks.length !== 1007) throw new Error('Prepare the complete catalog first: ../.venv/bin/python scripts/prepare_catalog.py');
if (catalog.default_model !== 'hybrid') throw new Error('Hybrid must remain the default.');
for (const track of catalog.tracks) {
  await stat(resolve(source, `.${track.audio}`));
  const pack = JSON.parse(await readFile(resolve(source, 'data/recommendations', `${track.id}.json`), 'utf8'));
  if (pack.corpus_version !== catalog.corpus_version || Object.keys(pack.methods).length !== 7) throw new Error(`Incomplete recommendations: ${track.id}`);
}
// dist is disposable, always inside app/. Research data is never changed.
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await cp(source, dist, { recursive: true });
let files = 0, bytes = 0;
async function count(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await count(path);
    else {
      const info = await stat(path);
      if (info.size > 25 * 1024 * 1024) throw new Error(`Cloudflare asset too large: ${relative(dist, path)}`);
      files++; bytes += info.size;
    }
  }
}
await count(dist);
if (files > 20000) throw new Error('Cloudflare Free file limit exceeded.');
console.log(`Built ${files.toLocaleString()} files (${(bytes / 1e6).toFixed(1)} MB) into app/dist/.\nAPI: app/functions/; migrations: app/migrations/.`);
