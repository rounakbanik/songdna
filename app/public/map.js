const NS = 'http://www.w3.org/2000/svg';
const COLORS = ['#1ed760', '#efbb78', '#9bbcf5', '#c6a5ee'];
// Equirectangular world, with a little extra space above/below the land.
function project([lat, lon]) { return [(lon + 180) * 1000 / 360, (90 - lat) * 500 / 180]; }
function element(tag, attributes = {}) {
  const node = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

export class WorldMap {
  constructor(svg, regions, select) {
    this.svg = svg;
    this.regions = regions;
    this.select = select;
    this.scale = 1;
    this.cx = 500;
    this.cy = 250;
    this.markers = [];
    this.base = element('g');
    this.paths = element('g');
    this.pins = element('g');
    svg.append(this.base, this.paths, this.pins);
    const grid = element('path', { class: 'graticule', d: this.gridPath() });
    this.base.append(grid);
    this.bindControls();
    this.loadLand();
    this.resizeObserver = new ResizeObserver(() => this.render());
    this.resizeObserver.observe(svg);
  }

  gridPath() {
    let d = '';
    for (let lat = -60; lat <= 60; lat += 30) {
      const [, y] = project([lat, 0]); d += `M0,${y}H1000`;
    }
    for (let lon = -120; lon <= 120; lon += 60) {
      const [x] = project([0, lon]); d += `M${x},65V425`;
    }
    return d;
  }

  async loadLand() {
    try {
      const response = await fetch('/data/land.json');
      if (!response.ok) throw new Error('Map geometry unavailable');
      const { polygons } = await response.json();
      for (const rings of polygons) {
        const d = rings.map(ring => ring.map(([lon, lat], i) => {
          const [x, y] = project([lat, lon]); return `${i ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`;
        }).join('') + 'Z').join('');
        this.base.append(element('path', { d, class: 'land', 'fill-rule': 'evenodd' }));
      }
    } catch {
      const message = document.querySelector('.map-disclaimer');
      message.textContent = 'World outline unavailable. Markers still show approximate regions.';
    }
  }

  update(tracks) {
    this.tracks = tracks;
    this.paths.replaceChildren();
    this.pins.replaceChildren();
    this.markers = [];
    document.querySelector('#map-tooltip').hidden = true;
    if (!tracks.length) return;
    const positions = tracks.map(track => project(this.regions[track.region]));
    positions.slice(1).forEach(([endX, endY], i) => {
      const [startX, startY] = positions[0];
      // Wrap across the date line using the shorter route; repeat the path
      // outside the view so it stays continuous at the world edges.
      let targetX = endX;
      if (targetX - startX > 500) targetX -= 1000;
      if (targetX - startX < -500) targetX += 1000;
      if (Math.hypot(targetX - startX, endY - startY) < 1) return;
      for (const shift of [-1000, 0, 1000]) {
        const controlX = (startX + targetX) / 2 + shift;
        const controlY = Math.min(startY, endY) - Math.min(95, Math.abs(targetX - startX) * .22);
        this.paths.append(element('path', { class: 'connection', stroke: COLORS[i + 1],
          d: `M${startX + shift},${startY} Q${controlX},${controlY} ${targetX + shift},${endY}` }));
      }
    });
    const groups = new Map();
    tracks.forEach((track, index) => {
      const region = groups.get(track.region) || [];
      region.push({ track, index }); groups.set(track.region, region);
    });
    groups.forEach(entries => {
      const [x, y] = project(this.regions[entries[0].track.region]);
      entries.forEach(({ track, index }, offset) => {
        const pin = element('g', { class: 'map-marker', role: 'button', tabindex: '0',
          'aria-label': `${index ? `Match ${index}` : 'Your song'}: ${track.id}, ${track.region}`, 'data-track': track.id });
        const ring = element('circle', { r: index ? '17' : '21', fill: COLORS[index],
          'fill-opacity': index ? '.09' : '.12', stroke: COLORS[index], 'stroke-opacity': '.3', class: 'marker-ring' });
        const circle = element('circle', { r: '11.5', fill: COLORS[index], stroke: '#152019', 'stroke-width': '2' });
        const text = element('text', { 'text-anchor': 'middle', dy: '4' });
        text.textContent = index || 'Q';
        pin.append(ring, circle, text);
        this.pins.append(pin);
        this.markers.push({ pin, x, y, offset: (offset - (entries.length - 1) / 2) * 27 });
        const choose = () => {
          this.select(track.id);
          this.setSelection(track.id);
          document.querySelector('#map-tooltip').hidden = true;
        };
        pin.addEventListener('pointerdown', () => { this.didDrag = false; });
        pin.addEventListener('click', event => { event.stopPropagation(); if (!this.didDrag) choose(); });
        pin.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(); }
        });
        const showTooltip = () => {
          const tooltip = document.querySelector('#map-tooltip');
          tooltip.textContent = `${index ? `Match ${index}` : 'Your song'} · ${track.region}`;
          tooltip.hidden = false;
        };
        pin.addEventListener('pointerenter', showTooltip);
        pin.addEventListener('focus', showTooltip);
        pin.addEventListener('pointerleave', () => document.querySelector('#map-tooltip').hidden = true);
        pin.addEventListener('blur', () => document.querySelector('#map-tooltip').hidden = true);
      });
    });
    this.reset();
    this.setSelection(tracks[0].id);
  }

  setSelection(id) {
    const index = this.tracks?.findIndex(track => track.id === id) ?? -1;
    if (index < 0) return;
    const track = this.tracks[index];
    const summary = document.querySelector('#map-selection');
    summary.querySelector('.selection-label').textContent = index ? `SIMILAR SONG ${index}` : 'YOUR SONG';
    summary.querySelector('.selection-label').style.color = COLORS[index];
    summary.querySelector('strong').textContent = track.region;
    summary.querySelector('span:last-child').textContent = `${track.id} · ${track.context}`;
    this.markers.forEach(({ pin }) => {
      const chosen = pin.dataset.track === id;
      pin.querySelector('.marker-ring').setAttribute('stroke-opacity', chosen ? '.9' : '.3');
      pin.setAttribute('aria-pressed', String(chosen));
    });
  }

  render() {
    const width = 1000 / this.scale, height = 500 / this.scale;
    this.cx = Math.max(width / 2, Math.min(1000 - width / 2, this.cx));
    this.cy = Math.max(height / 2, Math.min(500 - height / 2, this.cy));
    this.svg.setAttribute('viewBox', `${this.cx - width / 2} ${this.cy - height / 2} ${width} ${height}`);
    const rect = this.svg.getBoundingClientRect();
    const baseScale = Math.min(rect.width / 1000, rect.height / 500) || 1;
    const markerScale = 1 / (this.scale * baseScale);
    this.markers.forEach(({ pin, x, y, offset }) => {
      pin.setAttribute('transform', `translate(${x + offset * markerScale},${y}) scale(${markerScale})`);
    });
    document.querySelector('#zoom-out').disabled = this.scale <= 1;
    document.querySelector('#zoom-in').disabled = this.scale >= 4;
  }
  zoom(factor) { this.scale = Math.min(4, Math.max(1, this.scale * factor)); this.render(); }
  reset() { this.scale = 1; this.cx = 500; this.cy = 250; this.render(); }

  bindControls() {
    document.querySelector('#zoom-in').addEventListener('click', () => this.zoom(1.4));
    document.querySelector('#zoom-out').addEventListener('click', () => this.zoom(1 / 1.4));
    document.querySelector('#reset-map').addEventListener('click', () => this.reset());
    this.svg.addEventListener('wheel', event => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault(); this.zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12);
    }, { passive: false });
    this.svg.addEventListener('pointerdown', event => {
      if (event.target.closest('.map-marker')) return;
      this.drag = { x: event.clientX, y: event.clientY, cx: this.cx, cy: this.cy };
      this.didDrag = false;
      this.svg.setPointerCapture(event.pointerId);
      this.svg.classList.add('dragging');
    });
    this.svg.addEventListener('pointermove', event => {
      if (!this.drag) return;
      const dx = event.clientX - this.drag.x, dy = event.clientY - this.drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) this.didDrag = true;
      const rect = this.svg.getBoundingClientRect();
      const pixelsPerUnit = Math.min(rect.width / 1000, rect.height / 500) * this.scale;
      this.cx = this.drag.cx - dx / pixelsPerUnit;
      this.cy = this.drag.cy - dy / pixelsPerUnit;
      this.render();
    });
    const stop = () => { this.drag = null; this.svg.classList.remove('dragging'); };
    this.svg.addEventListener('pointerup', stop);
    this.svg.addEventListener('pointercancel', stop);
    this.svg.addEventListener('keydown', event => {
      if (event.target !== this.svg) return;
      const step = 45 / this.scale;
      if (['+', '='].includes(event.key)) this.zoom(1.4);
      else if (event.key === '-') this.zoom(1 / 1.4);
      else if (event.key === '0') this.reset();
      else if (event.key === 'ArrowLeft') this.cx -= step;
      else if (event.key === 'ArrowRight') this.cx += step;
      else if (event.key === 'ArrowUp') this.cy -= step;
      else if (event.key === 'ArrowDown') this.cy += step;
      else return;
      event.preventDefault(); this.render();
    });
  }
}
