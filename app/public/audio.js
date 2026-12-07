const PLAY = '<svg class="play-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 4 13 8-13 8z"/></svg>';
const PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h4v16H6zm8 0h4v16h-4z"/></svg>';
export function clock(seconds) { return `0:${String(Math.floor(Math.max(0, seconds || 0))).padStart(2, '0')}`; }
export { PLAY };

export class ClipPlayer {
  constructor(audio, onListen, onSelect, onError) {
    this.audio = audio;
    this.onListen = onListen;
    this.onSelect = onSelect;
    this.onError = onError;
    this.listened = new Map();
    this.times = new Map();
    this.lastTime = 0;
    audio.addEventListener('timeupdate', () => this.tick());
    audio.addEventListener('play', () => this.refresh());
    audio.addEventListener('pause', () => { this.tick(); this.refresh(); });
    audio.addEventListener('ended', () => this.refresh());
    audio.addEventListener('seeking', () => { this.lastTime = audio.currentTime; });
    audio.addEventListener('seeked', () => { this.lastTime = audio.currentTime; });
    audio.addEventListener('error', () => {
      if (!this.track) return;
      this.onError('This clip could not be played. Please try again.');
      this.refresh();
    });
    document.addEventListener('click', event => {
      const button = event.target.closest('[data-play]');
      if (button) this.toggle(button.dataset.play);
    });
    document.addEventListener('input', event => {
      const input = event.target.closest('[data-seek]');
      if (!input) return;
      const id = input.dataset.seek, time = Number(input.value);
      this.times.set(id, time);
      if (this.track?.id === id) { audio.currentTime = time; this.lastTime = time; }
      this.refresh();
    });
  }
  setTracks(tracks) {
    this.stop();
    this.tracks = new Map(tracks.map(track => [track.id, track]));
    this.refresh();
  }
  stop() {
    this.audio.pause();
    this.track = null;
    this.audio.removeAttribute('src');
    this.audio.load();
  }
  async toggle(id) {
    const track = this.tracks?.get(id);
    if (!track) return;
    if (this.track?.id === id && !this.audio.paused) { this.audio.pause(); return; }
    if (this.track?.id !== id) {
      this.audio.pause();
      this.track = track;
      this.audio.src = track.audio;
      this.audio.currentTime = (this.times.get(id) || 0) >= track.duration - .1 ? 0 : (this.times.get(id) || 0);
      this.lastTime = this.audio.currentTime;
    } else if (this.audio.currentTime >= track.duration - .1) {
      this.audio.currentTime = 0;
      this.lastTime = 0;
    }
    this.onSelect(id);
    try { await this.audio.play(); }
    catch { this.onError('Playback could not start. Tap play to try again.'); this.refresh(); }
  }
  tick() {
    if (!this.track) return;
    const id = this.track.id;
    const time = Math.min(this.track.duration, this.audio.currentTime);
    // A seek never counts as listening. Browser timeupdate gaps above 600 ms
    // are capped; this is playback telemetry, not proof of human attention.
    const delta = Math.max(0, Math.min(.6, time - this.lastTime));
    if (!this.audio.seeking && delta > 0) {
      this.listened.set(id, Math.min(this.track.duration * 1000, (this.listened.get(id) || 0) + delta * 1000));
      this.onListen();
    }
    this.lastTime = time;
    this.times.set(id, time);
    if (this.audio.currentTime >= this.track.duration && !this.audio.paused) this.audio.pause();
    this.refresh();
  }
  heard(id) { return Math.min(10000, Math.floor(this.listened.get(id) || 0)); }
  refresh() {
    for (const card of document.querySelectorAll('[data-clip]')) {
      const id = card.dataset.clip;
      const track = this.tracks?.get(id);
      if (!track) continue;
      const playing = this.track?.id === id && !this.audio.paused && !this.audio.ended;
      const time = this.times.get(id) || 0;
      const play = card.querySelector('[data-play]');
      play.innerHTML = playing ? PAUSE : PLAY;
      play.classList.toggle('playing', playing);
      play.setAttribute('aria-label', `${playing ? 'Pause' : 'Play'} ${id}`);
      play.setAttribute('aria-pressed', String(playing));
      card.querySelector('.wave-seek').style.setProperty('--progress', `${time / track.duration * 100}%`);
      card.querySelector('[data-seek]').value = time;
      card.querySelector('.current-time').textContent = clock(time);
    }
  }
}
