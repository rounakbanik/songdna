import { WorldMap } from './map.js';
import { ClipPlayer, clock, PLAY } from './audio.js';

const $ = selector => document.querySelector(selector);
const escape = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const THUMB = '<path d="M7 10v10H3V10zm0 0 5-7c2 0 3 1 2 4l-1 3h6a2 2 0 0 1 2 2l-2 7a2 2 0 0 1-2 1H7"/>';
const state = { model: 'hybrid', crossRegion: true, generation: 0, votes: new Map(), pending: new Set(), errors: new Map() };
const recommendations = new Map();
const isQa = new URLSearchParams(location.search).get('qa') === '1';
let catalog, trackMap, worldMap;
let browserId;
function newId() { return crypto.randomUUID(); }
function identity() {
  try {
    const stored = localStorage.getItem('songdna.participant.v1');
    if (/^[0-9a-f-]{36}$/i.test(stored || '')) return stored;
    const id = newId(); localStorage.setItem('songdna.participant.v1', id); return id;
  } catch { return newId(); }
}
browserId = isQa ? newId() : identity();

function notice(message, retry) {
  const container = $('#notice');
  container.replaceChildren();
  container.hidden = !message;
  if (!message) return;
  container.append(document.createTextNode(message));
  if (retry) {
    const button = document.createElement('button'); button.textContent = 'Try again';
    button.addEventListener('click', retry); container.append(button);
  }
}

function selectClip(id, fromMap = false) {
  worldMap?.setSelection(id);
  document.querySelectorAll('[data-clip]').forEach(card => card.classList.toggle('highlighted', fromMap && card.dataset.clip === id));
  if (fromMap) {
    const card = document.querySelector(`[data-clip="${id}"]`);
    card?.querySelector('[data-play]')?.focus({ preventScroll: true });
    if (innerWidth < 821) card?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
}
const player = new ClipPlayer($('#audio'), updateRatingControls, id => selectClip(id), message => notice(message));

function waveform(track) {
  const bars = track.waveform.map((value, i) => {
    const height = Math.max(3, value * 28);
    return `<rect x="${i * 5}" y="${(30 - height) / 2}" width="2.8" height="${height}" rx="1.4"/>`;
  }).join('');
  return `<svg class="waveform" viewBox="0 0 240 30" preserveAspectRatio="none" aria-hidden="true" fill="currentColor">${bars}</svg><svg class="waveform waveform-played" viewBox="0 0 240 30" preserveAspectRatio="none" aria-hidden="true" fill="currentColor">${bars}</svg>`;
}

function art(track) {
  const bars = track.waveform.filter((_, i) => i % 4 === 0).map((value, i) => {
    const height = 8 + value * 39;
    return `<rect x="${8 + i * 4.2}" y="${(64 - height) / 2}" width="2.2" height="${height}" rx="1.1"/>`;
  }).join('');
  return `<div class="album-art" aria-hidden="true"><svg viewBox="0 0 64 64"><rect width="64" height="64" fill="#244c31"/><circle cx="57" cy="6" r="40" fill="#1ed760" opacity=".08"/><g fill="#8ce1a7" opacity=".85">${bars}</g></svg></div>`;
}

function card(track, rank) {
  const query = rank === 0;
  return `<article class="${query ? 'query-card' : 'match-card'}" data-clip="${escape(track.id)}" data-rank="${rank}" aria-label="${query ? 'Your song' : `Similar song ${rank}`}: ${escape(track.id)}">
    <div class="clip-top">
      ${query ? art(track) : `<span class="match-rank" aria-label="Match ${rank}">${rank}</span>`}
      <div class="clip-info">${query ? '<span class="clip-label">YOUR SONG</span>' : ''}
        <${query ? 'h2' : 'h3'}>${escape(track.id)}</${query ? 'h2' : 'h3'}>
        <p class="clip-meta">${escape(track.region)}${query ? '' : ` · ${escape(track.context)}`}</p>
        <p class="clip-context">${escape(track.context)}</p>
      </div>
      <button class="play-button" data-play="${escape(track.id)}" aria-label="Play ${escape(track.id)}" aria-pressed="false">${PLAY}</button>
    </div>
    <div class="clip-timeline"><div class="wave-seek">${waveform(track)}<input type="range" min="0" max="${track.duration}" step="0.01" value="0" data-seek="${escape(track.id)}" aria-label="Seek within ${escape(track.id)}"></div><span class="clip-time"><span class="current-time">0:00</span> / ${clock(Math.round(track.duration))}</span></div>
    ${query ? '' : `<div class="rating-row"><span class="rating-prompt">Does this sound similar?</span><button class="rating-button" data-rate="yes" data-track="${escape(track.id)}" aria-label="Yes, ${escape(track.id)} sounds similar" aria-pressed="false" disabled><svg viewBox="0 0 24 24" aria-hidden="true">${THUMB}</svg><span>Yes</span></button><button class="rating-button" data-rate="no" data-track="${escape(track.id)}" aria-label="No, ${escape(track.id)} does not sound similar" aria-pressed="false" disabled><svg viewBox="0 0 24 24" aria-hidden="true" style="transform:rotate(180deg)">${THUMB}</svg><span>No</span></button><span class="rating-status" role="status"></span></div><p class="listening-hint">Listen to both clips to rate.</p>`}
  </article>`;
}

async function fetchPack(id) {
  if (recommendations.has(id)) return recommendations.get(id);
  const response = await fetch(`/data/recommendations/${id}.json`);
  if (!response.ok) throw new Error('Recommendations could not be loaded.');
  const pack = await response.json();
  if (pack.corpus_version !== catalog.corpus_version) throw new Error('The collection was updated. Refresh the page to continue.');
  recommendations.set(id, pack);
  if (recommendations.size > 50) recommendations.delete(recommendations.keys().next().value);
  return pack;
}

async function savePresentation(context) {
  if (context.saved) return;
  if (context.saving) return context.saving;
  context.saving = (async () => {
    const response = await fetch('/api/presentations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: context.id, participant_id: context.participantId, query_id: context.queryId,
        model_id: context.model, cross_region: context.crossRegion, corpus_version: catalog.corpus_version,
        consent_version: 'open-ratings-v1', is_test: isQa }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'The comparison could not be saved.');
    context.saved = true;
  })();
  try { await context.saving; }
  finally { context.saving = null; }
}

async function loadQuery(id, { updateUrl = true } = {}) {
  const generation = ++state.generation;
  player.stop();
  state.queryId = id;
  state.votes = new Map(); state.errors = new Map(); state.pending = new Set();
  state.context = null;
  $('#workspace').setAttribute('aria-busy', 'true');
  $('#matches').innerHTML = '<div class="loading-card"><span class="loading-line"></span><p>Finding similar sounds…</p></div>';
  const query = trackMap.get(id);
  $('#query-slot').innerHTML = card(query, 0);
  notice('');
  try {
    const pack = await fetchPack(id);
    if (generation !== state.generation) return;
    const key = state.crossRegion ? 'cross_region' : 'all';
    const candidates = pack.methods[state.model][key];
    const matches = candidates.map(([candidateId]) => trackMap.get(candidateId));
    if (matches.length !== 3 || matches.some(track => !track)) throw new Error('These matches are not available.');
    state.matches = matches;
    state.context = { id: newId(), participantId: browserId, queryId: id, model: state.model,
      crossRegion: state.crossRegion, saved: false, saving: null, generation };
    $('#matches').innerHTML = matches.map((track, i) => card(track, i + 1)).join('');
    player.setTracks([query, ...matches]);
    worldMap.update([query, ...matches]);
    updateRatingControls();
    $('#workspace').setAttribute('aria-busy', 'false');
    if (updateUrl) {
      const params = new URLSearchParams({ song: id, model: state.model, regions: state.crossRegion ? 'different' : 'all' });
      if (isQa) params.set('qa', '1');
      history.replaceState(null, '', `?${params}`);
    }
    $('#announcer').textContent = `Three matches loaded for ${id}.`;
    // The first rating records all three shown candidates, including unanswered
    // comparisons. Browsing without rating creates no server-side participant.
  } catch (error) {
    if (generation !== state.generation) return;
    $('#matches').replaceChildren();
    state.matches = [];
    worldMap.update([query]);
    player.setTracks([query]);
    $('#workspace').setAttribute('aria-busy', 'false');
    notice(error.message, () => loadQuery(id));
  }
}

function updateRatingControls() {
  if (!state.context) return;
  const queryReady = player.heard(state.queryId) >= 3000;
  for (const track of state.matches || []) {
    const element = document.querySelector(`[data-clip="${track.id}"]`);
    if (!element) continue;
    const ready = queryReady && player.heard(track.id) >= 3000;
    const pending = state.pending.has(track.id);
    const voted = state.votes.has(track.id);
    for (const button of element.querySelectorAll('[data-rate]')) {
      button.disabled = !ready || pending;
      button.setAttribute('aria-pressed', String(voted && state.votes.get(track.id) === (button.dataset.rate === 'yes')));
      button.title = ready ? 'Your personal impression is what matters.' : 'Listen to at least three seconds of both clips.';
    }
    const status = element.querySelector('.rating-status');
    const error = state.errors.get(track.id);
    status.replaceChildren();
    status.classList.toggle('error', Boolean(error));
    if (pending) status.textContent = 'Saving…';
    else if (error) {
      const retry = document.createElement('button'); retry.textContent = 'Retry';
      retry.addEventListener('click', () => rate(track.id, error.vote)); status.append(retry);
    } else if (voted) status.textContent = 'Saved';
    const hint = element.querySelector('.listening-hint');
    hint.hidden = ready && !error;
    hint.textContent = error ? 'Not saved. Please try again.' : queryReady ? 'Listen to this clip to rate.' : 'Listen to both clips to rate.';
  }
  $('#rated-count').textContent = state.votes.size ? `${state.votes.size} of 3 rated` : 'Listen, then rate';
}

async function rate(trackId, similar) {
  const context = state.context;
  if (!context || state.pending.has(trackId)) return;
  state.pending.add(trackId); state.errors.delete(trackId); updateRatingControls();
  try {
    await savePresentation(context);
    const response = await fetch(`/api/presentations/${context.id}/ratings/${trackId}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ participant_id: context.participantId, similar,
        query_listened_ms: player.heard(context.queryId), candidate_listened_ms: player.heard(trackId) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Your rating could not be saved.');
    if (context !== state.context) return;
    state.votes.set(trackId, similar);
    notice('');
    $('#announcer').textContent = `Rating saved for ${trackId}.`;
  } catch (error) {
    if (context !== state.context) return;
    state.errors.set(trackId, { vote: similar, message: error.message });
    $('#announcer').textContent = 'Your rating was not saved. Use Retry to save it.';
  } finally {
    if (context === state.context) { state.pending.delete(trackId); updateRatingControls(); }
  }
}

function renderSearch() {
  const term = $('#song-search').value.trim().toLocaleLowerCase();
  const results = catalog.tracks.filter(track => `${track.id} ${track.region} ${track.context} ${track.language}`.toLocaleLowerCase().includes(term));
  const visible = results.slice(0, 80);
  $('#search-count').textContent = `${results.length.toLocaleString()} ${results.length === 1 ? 'song' : 'songs'}${results.length > 80 ? ' · showing the first 80; type to narrow your search' : ''}`;
  $('#song-results').innerHTML = visible.length ? visible.map(track => `<div role="listitem"><button class="song-option" data-choose="${escape(track.id)}" aria-current="${track.id === state.queryId}"><span class="option-swatch" aria-hidden="true">♫</span><span class="option-main"><strong>${escape(track.id)}</strong><small>${escape(track.region)}</small></span><span class="option-context">${escape(track.context)}</span></button></div>`).join('') : '<p class="empty-results">No songs found. Try a region, like “Polynesia”.</p>';
}

function openBrowser() {
  $('#song-search').value = '';
  renderSearch(); $('#song-dialog').showModal(); $('#song-search').focus();
}

function bindEvents() {
  $('#choose-song').addEventListener('click', openBrowser);
  $('#song-search').addEventListener('input', renderSearch);
  $('#song-results').addEventListener('click', event => {
    const button = event.target.closest('[data-choose]');
    if (button) { $('#song-dialog').close(); loadQuery(button.dataset.choose); }
  });
  $('#shuffle').addEventListener('click', () => {
    const alternatives = catalog.tracks.filter(track => track.id !== state.queryId);
    loadQuery(alternatives[Math.floor(Math.random() * alternatives.length)].id);
  });
  $('#model').addEventListener('change', event => { state.model = event.target.value; loadQuery(state.queryId); });
  $('#cross-region').addEventListener('change', event => { state.crossRegion = event.target.checked; loadQuery(state.queryId); });
  $('#matches').addEventListener('click', event => {
    const button = event.target.closest('[data-rate]');
    if (button && !button.disabled) rate(button.dataset.track, button.dataset.rate === 'yes');
  });
  for (const id of ['about-button', 'privacy-button']) $( `#${id}`).addEventListener('click', () => $('#about-dialog').showModal());
  document.querySelectorAll('.close-dialog').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
  document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  }));
  $('#forget-browser').addEventListener('click', () => {
    browserId = newId();
    try { localStorage.setItem('songdna.participant.v1', browserId); } catch { /* This visit still gets a fresh ID. */ }
    $('#forget-status').textContent = 'A new browser identity is ready. Previously submitted ratings remain in the research database.';
    loadQuery(state.queryId);
  });
  document.addEventListener('keydown', event => {
    if (event.key === '/' && !document.querySelector('dialog[open]') && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
      event.preventDefault(); openBrowser();
    }
  });
  addEventListener('offline', () => notice('You’re offline. Ratings will need a connection to save.'));
  addEventListener('online', () => notice('You’re back online. Retry any unsaved ratings.'));
}

async function boot() {
  try {
    const response = await fetch('/data/catalog.json', { cache: 'no-cache' });
    if (!response.ok) throw new Error('The music collection could not be loaded.');
    catalog = await response.json();
    if (!catalog.ready) throw new Error('The collection is being prepared. Please try again shortly.');
    trackMap = new Map(catalog.tracks.map(track => [track.id, track]));
    const params = new URLSearchParams(location.search);
    // Hybrid is the default for a fresh visit. Shared links can preserve a selection.
    state.model = catalog.methods.some(method => method.id === params.get('model')) ? params.get('model') : 'hybrid';
    state.crossRegion = params.get('regions') !== 'all';
    $('#model').innerHTML = catalog.methods.map(method => `<option value="${method.id}">${escape(method.label)}</option>`).join('');
    $('#model').value = state.model; $('#cross-region').checked = state.crossRegion;
    $('#collection-count').textContent = `${catalog.tracks.length.toLocaleString()} songs · ${Object.keys(catalog.regions).length} regions`;
    for (const id of ['choose-song', 'shuffle', 'model', 'cross-region']) $(`#${id}`).disabled = false;
    worldMap = new WorldMap($('#map-svg'), catalog.regions, id => selectClip(id, true));
    if (isQa) $('.site-footer p').textContent = 'Test session — these ratings are excluded from the research dataset.';
    bindEvents();
    const queryId = trackMap.has(params.get('song')) ? params.get('song') : catalog.default_query;
    await loadQuery(queryId);
  } catch (error) {
    $('#workspace').setAttribute('aria-busy', 'false');
    $('#query-slot').innerHTML = '<div class="loading-card"><p>The collection isn’t ready to play yet.</p></div>';
    notice(error.message, () => location.reload());
  }
}
boot();
