import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalDatabase } from './local-db.mjs';
import { handleApi } from '../server/api.js';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicDirectory = resolve(app, 'public');
const database = resolve(app, process.env.SONGDNA_DB || '.local/ratings.sqlite');
const port = Number(process.env.PORT || 4173);
const DB = openLocalDatabase(database);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
};

async function staticAsset(request) {
  const url = new URL(request.url);
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { return new Response('Bad request', { status: 400 }); }
  const path = resolve(publicDirectory, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!path.startsWith(publicDirectory + sep) || pathname.includes('\0')) return new Response('Not found', { status: 404 });
  try {
    const info = await stat(path);
    if (!info.isFile()) return new Response('Not found', { status: 404 });
    const headers = { ...SECURITY, 'Content-Type': MIME[extname(path)] || 'application/octet-stream',
      'Accept-Ranges': 'bytes', 'Cache-Control': path.includes('/audio/') ? 'public, max-age=31536000, immutable' : 'no-cache' };
    let status = 200;
    let data = await readFile(path);
    const range = request.headers.get('range');
    if (range) {
      const match = range.match(/^bytes=(\d*)-(\d*)$/);
      if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${data.length}` } });
      const start = match[1] ? Number(match[1]) : Math.max(0, data.length - Number(match[2]));
      const end = match[1] && match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
      if (start >= data.length || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${data.length}` } });
      headers['Content-Range'] = `bytes ${start}-${end}/${data.length}`;
      data = data.subarray(start, end + 1); status = 206;
    }
    headers['Content-Length'] = String(data.length);
    return new Response(request.method === 'HEAD' ? null : data, { status, headers });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return new Response('Not found', { status: 404 });
    throw error;
  }
}

const env = { DB, ASSETS: { fetch: staticAsset } };
const server = createServer(async (incoming, outgoing) => {
  try {
    const method = incoming.method || 'GET';
    const url = new URL(incoming.url || '/', `http://127.0.0.1:${port}`);
    const chunks = [];
    let size = 0;
    for await (const chunk of incoming) {
      size += chunk.length;
      if (size > 8192) { outgoing.writeHead(413, SECURITY); outgoing.end('Request too large'); return; }
      chunks.push(chunk);
    }
    const request = new Request(url, { method, headers: incoming.headers,
      body: ['GET', 'HEAD'].includes(method) ? undefined : Buffer.concat(chunks) });
    const response = url.pathname.startsWith('/api/') ? await handleApi(request, env) : await staticAsset(request);
    outgoing.writeHead(response.status, { ...SECURITY, ...Object.fromEntries(response.headers) });
    outgoing.end(method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('Local server error:', error.message);
    if (!outgoing.headersSent) outgoing.writeHead(500, { 'Content-Type': 'text/plain', ...SECURITY });
    outgoing.end('Local server error');
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`SongDNA is running\nLocal: http://127.0.0.1:${port}\nRatings: ${database}`);
});
function close() { server.close(() => process.exit(0)); }
process.on('SIGINT', close); process.on('SIGTERM', close);
