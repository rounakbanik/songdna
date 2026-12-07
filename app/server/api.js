// Shared by the actual Pages Functions and the local development server.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRACK = /^NHS2-[A-Z0-9]{4}$/;
const MODELS = new Set(['hybrid', 'acoustic', 'mert', 'clap', 'acoustic_mert', 'acoustic_clap', 'neural_mix']);
const CONSENT_VERSION = 'open-ratings-v1';

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

async function readBody(request) {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new RequestError(415, 'Send JSON.');
  }
  const declaredSize = Number(request.headers.get('content-length') || 0);
  if (declaredSize > 4096) throw new RequestError(413, 'Request is too large.');
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, 'Missing request body.');
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 4096) { await reader.cancel(); throw new RequestError(413, 'Request is too large.'); }
    chunks.push(value);
  }
  const data = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
  try {
    const body = JSON.parse(new TextDecoder().decode(data));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch { throw new RequestError(400, 'Invalid JSON.'); }
}

function validateParticipant(body) {
  if (!UUID.test(body.participant_id || '')) throw new RequestError(400, 'Invalid participant ID.');
}

async function newPresentation(request, env) {
  const body = await readBody(request);
  validateParticipant(body);
  if (!UUID.test(body.id || '') || !TRACK.test(body.query_id || '') || !MODELS.has(body.model_id)
      || typeof body.cross_region !== 'boolean' || body.consent_version !== CONSENT_VERSION
      || (body.is_test !== undefined && typeof body.is_test !== 'boolean')) {
    throw new RequestError(400, 'Invalid listening comparison.');
  }
  // The trusted, precomputed server asset supplies candidates and scores.
  // Candidate IDs, ranks, scores and model versions never come from the client.
  const assetUrl = new URL(`/data/recommendations/${body.query_id}.json`, request.url);
  const response = await env.ASSETS.fetch(new Request(assetUrl));
  if (!response.ok) throw new RequestError(404, 'This recording is not available.');
  const pack = await response.json();
  if (pack.corpus_version !== body.corpus_version) throw new RequestError(409, 'The collection was updated. Please refresh.');
  const key = body.cross_region ? 'cross_region' : 'all';
  const candidates = pack.methods?.[body.model_id]?.[key];
  if (!Array.isArray(candidates) || candidates.length !== 3) throw new Error('Incomplete recommendation asset');
  const expected = {
    participant_id: body.participant_id, query_id: body.query_id, model_id: body.model_id,
    model_version: pack.model_versions[body.model_id], corpus_version: pack.corpus_version,
    cross_region: body.cross_region ? 1 : 0, candidates_json: JSON.stringify(candidates),
  };
  const existing = await env.DB.prepare('SELECT * FROM presentations WHERE id = ?').bind(body.id).first();
  if (existing) {
    if (Object.keys(expected).some(key => existing[key] !== expected[key])) throw new RequestError(409, 'Comparison ID already used.');
    return json({ id: body.id });
  }
  const usage = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM presentations WHERE participant_id = ? AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minute')"
  ).bind(body.participant_id).first();
  if (usage.count >= 30) throw new RequestError(429, 'Please wait a moment before choosing another song.');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO participants (id, consent_version) VALUES (?, ?) ON CONFLICT(id) DO NOTHING')
      .bind(body.participant_id, body.is_test ? 'internal-qa-v1' : CONSENT_VERSION),
    env.DB.prepare(`INSERT INTO presentations
      (id, participant_id, query_id, model_id, model_version, corpus_version, cross_region, candidates_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .bind(body.id, expected.participant_id, expected.query_id, expected.model_id, expected.model_version,
        expected.corpus_version, expected.cross_region, expected.candidates_json),
  ]);
  // Validate the winning row as well, including a concurrent idempotent retry.
  const stored = await env.DB.prepare('SELECT * FROM presentations WHERE id = ?').bind(body.id).first();
  if (Object.keys(expected).some(key => stored[key] !== expected[key])) throw new RequestError(409, 'Comparison ID already used.');
  return json({ id: body.id }, 201);
}

async function rate(request, env, presentationId, candidateId) {
  const body = await readBody(request);
  validateParticipant(body);
  if (!UUID.test(presentationId) || !TRACK.test(candidateId)
      || ![true, false].includes(body.similar)
      || !Number.isInteger(body.query_listened_ms) || !Number.isInteger(body.candidate_listened_ms)
      || Math.min(body.query_listened_ms, body.candidate_listened_ms) < 3000
      || Math.max(body.query_listened_ms, body.candidate_listened_ms) > 10000) {
    throw new RequestError(400, 'Listen to both clips before rating.');
  }
  const presentation = await env.DB.prepare('SELECT * FROM presentations WHERE id = ? AND participant_id = ?')
    .bind(presentationId, body.participant_id).first();
  if (!presentation) throw new RequestError(404, 'Comparison not found.');
  const candidates = JSON.parse(presentation.candidates_json);
  if (!candidates.some(([id]) => id === candidateId)) throw new RequestError(400, 'Recording is not in this comparison.');
  await env.DB.prepare(`INSERT INTO ratings
    (presentation_id, candidate_id, similar, query_listened_ms, candidate_listened_ms)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(presentation_id, candidate_id) DO UPDATE SET
      similar = excluded.similar, query_listened_ms = excluded.query_listened_ms,
      candidate_listened_ms = excluded.candidate_listened_ms,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`)
    .bind(presentationId, candidateId, body.similar ? 1 : 0, body.query_listened_ms, body.candidate_listened_ms).run();
  return json({ saved: true, candidate_id: candidateId, similar: body.similar });
}

export async function handleApi(request, env) {
  const url = new URL(request.url);
  try {
    if (request.method === 'GET' && url.pathname === '/api/health') {
      if (!env.DB) return json({ ready: false }, 503);
      await env.DB.prepare('SELECT 1 AS ready FROM participants LIMIT 1').first();
      return json({ ready: true });
    }
    if (!env.DB || !env.ASSETS) throw new RequestError(503, 'Ratings are temporarily unavailable. Please try again later.');
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) throw new RequestError(403, 'This request must come from SongDNA.');
    if (request.method === 'POST' && url.pathname === '/api/presentations') return await newPresentation(request, env);
    const match = url.pathname.match(/^\/api\/presentations\/([^/]+)\/ratings\/([^/]+)$/);
    if (match && request.method === 'PUT') return await rate(request, env, match[1], match[2]);
    return json({ error: 'Not found.' }, 404);
  } catch (error) {
    if (error instanceof RequestError) return json({ error: error.message }, error.status);
    // Avoid logging participant identifiers, request bodies, or rating content.
    console.error('SongDNA storage request failed:', error.name || 'Error');
    return json({ error: 'Your rating could not be saved. Please try again.' }, 503);
  }
}
