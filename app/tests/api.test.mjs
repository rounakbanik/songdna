import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { openLocalDatabase } from '../scripts/local-db.mjs';
import { handleApi } from '../server/api.js';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = {
  query_id: 'NHS2-UWXD', corpus_version: 'test-corpus-v1', model_versions: { hybrid: 'test-hybrid-v1' },
  methods: { hybrid: { cross_region: [['NHS2-QIQS', .95], ['NHS2-ZJ3C', .92], ['NHS2-Q6FQ', .91]],
    all: [['NHS2-Q6FQ', .99], ['NHS2-QIQS', .95], ['NHS2-ZJ3C', .92]] } },
};

async function setup(t) {
  await mkdir(resolve(app, '.cache'), { recursive: true });
  const directory = await mkdtemp(resolve(app, '.cache/api-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = resolve(directory, 'ratings.sqlite');
  const DB = openLocalDatabase(database);
  const env = { DB, ASSETS: { fetch: async request => new URL(request.url).pathname === '/data/recommendations/NHS2-UWXD.json'
    ? Response.json(fixture) : new Response('Not found', { status: 404 }) } };
  const body = { id: randomUUID(), participant_id: randomUUID(), query_id: 'NHS2-UWXD', model_id: 'hybrid',
    cross_region: true, corpus_version: fixture.corpus_version, consent_version: 'open-ratings-v1' };
  async function request(path, method, data, headers = {}) {
    return handleApi(new Request('https://songdna.example' + path, { method,
      headers: { 'Content-Type': 'application/json', Origin: 'https://songdna.example', ...headers }, body: JSON.stringify(data) }), env);
  }
  const present = data => request('/api/presentations', 'POST', data || body);
  const vote = (similar, changes = {}, candidate = 'NHS2-QIQS') => request(`/api/presentations/${body.id}/ratings/${candidate}`, 'PUT',
    { participant_id: body.participant_id, similar, query_listened_ms: 5000, candidate_listened_ms: 4000, ...changes });
  return { directory, database, DB, env, body, request, present, vote };
}

test('persists server-owned candidates and versions; retries are idempotent', async t => {
  const { DB, body, present } = await setup(t);
  assert.equal((await present({ ...body, candidates: [['NHS2-FAKE', 1]], model_version: 'forged' })).status, 201);
  assert.equal((await present()).status, 200);
  const row = await DB.prepare('SELECT * FROM presentations').first();
  assert.deepEqual(JSON.parse(row.candidates_json), fixture.methods.hybrid.cross_region);
  assert.equal(row.model_version, 'test-hybrid-v1');
  assert.equal((await DB.prepare('SELECT COUNT(*) AS count FROM presentations').first()).count, 1);
  assert.equal((await present({ ...body, cross_region: false })).status, 409);
});

test('thumbs down is stored as zero; changing a vote updates one durable row', async t => {
  const { DB, database, present, vote } = await setup(t);
  await present();
  assert.equal((await vote(true)).status, 200);
  assert.equal((await vote(false)).status, 200);
  const reopened = openLocalDatabase(database);
  const row = await reopened.prepare('SELECT * FROM ratings').first();
  assert.equal(row.similar, 0);
  assert.equal(row.query_listened_ms, 5000);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS count FROM ratings').first()).count, 1);
});

test('rejects self/unshown candidates, another participant, and insufficient listening', async t => {
  const { present, vote } = await setup(t);
  await present();
  assert.equal((await vote(true, {}, 'NHS2-UWXD')).status, 400);
  assert.equal((await vote(true, {}, 'NHS2-FAKE')).status, 400);
  assert.equal((await vote(true, { participant_id: randomUUID() })).status, 404);
  assert.equal((await vote(true, { query_listened_ms: 2999 })).status, 400);
  assert.equal((await vote(true, { candidate_listened_ms: 50000 })).status, 400);
  assert.equal((await vote('false')).status, 400);
});

test('validates corpus, model, identifier, content type, origin, and body size', async t => {
  const { present, body, request, env } = await setup(t);
  assert.equal((await present({ ...body, corpus_version: 'old' })).status, 409);
  assert.equal((await present({ ...body, model_id: 'unknown' })).status, 400);
  assert.equal((await present({ ...body, query_id: '../../private' })).status, 400);
  assert.equal((await request('/api/presentations', 'POST', body, { Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await request('/api/presentations', 'POST', body, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await present({ ...body, padding: 'x'.repeat(5000) })).status, 413);
  const malformed = new Request('https://songdna.example/api/presentations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{broken' });
  assert.equal((await handleApi(malformed, env)).status, 400);
});

test('all-region selection stores its actual ranking rather than the cross-region ranking', async t => {
  const { present, body, DB } = await setup(t);
  assert.equal((await present({ ...body, cross_region: false })).status, 201);
  const stored = await DB.prepare('SELECT candidates_json, cross_region FROM presentations').first();
  assert.equal(stored.cross_region, 0);
  assert.deepEqual(JSON.parse(stored.candidates_json), fixture.methods.hybrid.all);
});

test('database failures never return a successful save', async t => {
  const { env, body } = await setup(t);
  const failing = { ...env, DB: { prepare() { throw new Error('Unavailable'); } } };
  const response = await handleApi(new Request('https://songdna.example/api/presentations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), failing);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).saved, undefined);
});

test('public export distinguishes unanswered from downvotes and removes private identifiers', async t => {
  const { present, vote, directory, database, body } = await setup(t);
  await present(); await vote(false);
  const output = resolve(directory, 'public.csv');
  execFileSync('python3', [resolve(app, 'scripts/export_ratings.py'), '--database', database, '--output', output,
    '--salt-file', resolve(directory, 'salt')], { encoding: 'utf8' });
  const content = await readFile(output, 'utf8');
  assert.ok(!content.includes(body.participant_id));
  assert.ok(!content.includes(body.id));
  const summary = JSON.parse(await readFile(output.replace('.csv', '.metadata.json'), 'utf8'));
  assert.equal(summary.comparisons, 3); assert.equal(summary.ratings, 1); assert.equal(summary.unrated, 2);
  const rows = JSON.parse(execFileSync('python3', ['-c', 'import csv,json,sys;print(json.dumps(list(csv.DictReader(open(sys.argv[1])))))', output], { encoding: 'utf8' }));
  assert.deepEqual(rows.map(row => row.similar), ['0', '', '']);
  assert.ok(rows.every(row => row.participant_id.length === 24));
});

test('deployment smoke-test votes are tagged and excluded from research exports', async t => {
  const { present, vote, directory, database, body, DB } = await setup(t);
  assert.equal((await present({ ...body, is_test: true })).status, 201);
  assert.equal((await vote(true)).status, 200);
  assert.equal((await DB.prepare('SELECT consent_version FROM participants').first()).consent_version, 'internal-qa-v1');
  const output = resolve(directory, 'without-tests.csv');
  execFileSync('python3', [resolve(app, 'scripts/export_ratings.py'), '--database', database, '--output', output,
    '--salt-file', resolve(directory, 'salt')], { encoding: 'utf8' });
  const summary = JSON.parse(await readFile(output.replace('.csv', '.metadata.json'), 'utf8'));
  assert.equal(summary.comparisons, 0);
  assert.equal(summary.ratings, 0);
});
