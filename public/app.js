/* global L */
const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
const clock = at => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const km = m => `${(m / 1000).toFixed(1)} km`;

let token = sessionStorage.getItem('token');
const vehicles = new Map(), pins = new Map();
let events = [], chosen = null, looked = false;

const map = L.map('map').setView([-1.2864, 36.8232], 12);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
const zoneLayer = L.layerGroup().addTo(map), trackLayer = L.layerGroup().addTo(map);

async function api(method, path, body) {
  const r = await fetch('/api/' + path, { method, headers: { Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
  const answer = r.status === 204 ? null : await r.json();
  if (!r.ok) throw new Error(answer.error);
  return answer;
}

// ---- The live line

let wait = 1000;
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
  ws.onopen = () => ws.send(JSON.stringify({ token }));
  ws.onmessage = e => take(JSON.parse(e.data));
  ws.onclose = e => {
    if (e.code === 4401) {
      sessionStorage.removeItem('token');
      show(false);
      $('refused').textContent = "That token isn't right.";
      return;
    }
    $('line').textContent = 'Connection lost, trying again';
    setTimeout(connect, wait + Math.random() * 500); // not all maps in the same instant
    wait = Math.min(wait * 2, 30_000);
  };
}

function take(m) {
  if (m.type === 'hello') {
    wait = 1000;
    sessionStorage.setItem('token', token);
    show(true);
    for (const id of vehicles.keys()) if (!m.vehicles.some(v => v.id === id)) remove(id);
    m.vehicles.forEach(place);
    events = m.events;
    drawZones(m.zones);
    drawEvents();
    drawList();
    const seen = m.vehicles.filter(v => v.last).map(v => [v.last.lat, v.last.lon]);
    if (!looked && seen.length) { map.fitBounds(seen, { padding: [60, 60], maxZoom: 15 }); looked = true; }
  } else if (m.type === 'vehicles') {
    m.vehicles.forEach(place);
    drawList();
  } else if (m.type === 'event') {
    events = [m.event, ...events].slice(0, 50);
    drawEvents();
  } else if (m.type === 'zones') drawZones(m.zones);
  else if (m.type === 'removed') { remove(m.id); drawList(); }
}

function show(signedIn) {
  $('enter').hidden = signedIn;
  for (const id of ['fleet', 'news', 'places']) $(id).hidden = !signedIn;
  $('line').textContent = signedIn ? 'Live' : 'Signed out';
}

// ---- Vehicles

/** An arrow for moving, a square for stopped, a cross for offline: the shape says it, not only the colour. */
function icon(v, heading = v.last.heading) {
  const colour = { moving: '#1b64be', stopped: '#6b7682', offline: '#b3352f' }[v.status];
  const shape = v.status === 'moving' ? `<path d="M12 2 20 21 12 16.5 4 21Z" transform="rotate(${Number(heading)} 12 12)"/>`
    : v.status === 'offline' ? '<path d="M5 8 8 5 12 9 16 5 19 8 15 12 19 16 16 19 12 15 8 19 5 16 9 12Z"/>' : '<rect x="5" y="5" width="14" height="14" rx="3"/>';
  const pin = el('div', { className: 'pin' }, el('b', {}, v.name));
  pin.insertAdjacentHTML('afterbegin', `<svg width="28" height="28" viewBox="0 0 24 24" fill="${colour}" stroke="#fff" stroke-width="1.5">${shape}</svg>`);
  return L.divIcon({ html: pin, className: '', iconSize: [28, 28] });
}

function place(v) {
  vehicles.set(v.id, v);
  if (!v.last) return;
  const at = [v.last.lat, v.last.lon];
  if (!pins.has(v.id)) pins.set(v.id, L.marker(at, { title: v.name, icon: icon(v) }).on('click', () => choose(v.id)).addTo(map));
  pins.get(v.id).setLatLng(at).setIcon(icon(v));
  if (v.id === chosen) drawChosen();
}

function remove(id) {
  vehicles.delete(id);
  pins.get(id)?.remove();
  pins.delete(id);
  if (chosen === id) choose(null);
}

const said = v => v.status === 'moving' ? `${Math.round(v.last.speed)} km/h` : v.status === 'new' ? 'no report yet' : v.status;

function drawList() {
  const focused = document.activeElement?.dataset?.id;
  $('vehicles').replaceChildren(...[...vehicles.values()].sort((a, b) => a.name.localeCompare(b.name)).map(v => {
    const b = el('button', { type: 'button', onclick: () => choose(v.id === chosen ? null : v.id) }, el('span', {}, v.name), el('span', { className: `state ${v.status}` }, said(v)),
      el('span', { className: 'quiet' }, v.plate), el('span', { className: 'quiet' }, v.zones.join(', ')));
    b.dataset.id = v.id;
    b.setAttribute('aria-pressed', String(v.id === chosen));
    return el('li', {}, b);
  }));
  if (!vehicles.size) $('vehicles').append(el('li', { className: 'quiet' }, 'None yet. Add one through the API, or run the simulator.'));
  if (focused) $('vehicles').querySelector(`[data-id="${focused}"]`)?.focus();
}

let trips = [];
async function choose(id) {
  chosen = id;
  closeReplay();
  trips = [];
  $('chosen').hidden = id === null;
  drawList();
  if (id === null) return;
  drawChosen();
  const v = vehicles.get(id);
  if (v.last) map.panTo([v.last.lat, v.last.lon]);
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const found = await api('GET', `vehicles/${id}/trips?from=${midnight.toISOString()}`);
  if (chosen !== id) return;
  trips = found;
  drawChosen();
}

function drawChosen() {
  const v = vehicles.get(chosen);
  $('chosen').replaceChildren(el('h2', {}, `${v.name}, ${v.plate}`),
    el('div', { className: 'quiet' }, v.last ? `${said(v)}, last heard at ${clock(v.last.at)}. Limit ${v.speedLimit} km/h.` : 'It has not reported yet.'),
    trips.length ? el('ul', {}, ...trips.slice(-8).reverse().map(t => el('li', {}, el('button', { type: 'button', onclick: () => replay(t) },
      `${clock(t.started)} to ${t.ended ? clock(t.ended) : 'now'}: ${km(t.ended ? t.metres : v.trip?.metres ?? t.metres)}, up to ${Math.round(t.top)} km/h`)))) : el('div', { className: 'quiet' }, 'No trips today.'));
}

// ---- Replay

let points = [], ghost, timer;
async function replay(trip) {
  const v = vehicles.get(chosen);
  const track = await api('GET', `vehicles/${chosen}/track?from=${new Date(trip.started).toISOString()}&to=${new Date(trip.ended ?? Date.now()).toISOString()}&tolerance=3`);
  closeReplay();
  points = track.points;
  if (points.length < 2) return;
  const line = L.polyline(points.map(p => [p.lat, p.lon]), { color: '#1b64be', weight: 5, opacity: .65 }).addTo(trackLayer);
  map.fitBounds(line.getBounds(), { padding: [50, 80] });
  ghost = L.marker([points[0].lat, points[0].lon], { icon: icon({ ...v, name: 'Replay', status: 'moving' }, points[0].heading), zIndexOffset: 1000 }).addTo(trackLayer);
  $('at').max = String(points.at(-1).at - points[0].at);
  $('at').value = '0';
  $('replay').hidden = false;
  moment();
}

function moment() {
  const at = points[0].at + Number($('at').value);
  const i = Math.max(1, points.findIndex(p => p.at >= at));
  const a = points[i - 1], b = points[i], t = (at - a.at) / (b.at - a.at);
  ghost.setLatLng([a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t]);
  ghost.setIcon(icon({ name: 'Replay', status: 'moving' }, b.heading));
  $('moment').textContent = `${clock(at)}, ${Math.round(a.speed + (b.speed - a.speed) * t)} km/h`;
}
function pause() { clearInterval(timer); timer = undefined; $('play').textContent = 'Play'; }
function closeReplay() { pause(); trackLayer.clearLayers(); $('replay').hidden = true; }
$('at').oninput = moment;
$('stop').onclick = closeReplay;
$('play').onclick = () => {
  if (timer) return pause();
  if ($('at').value === $('at').max) $('at').value = '0';
  const step = Number($('at').max) / 400; // any trip takes 20 seconds
  $('play').textContent = 'Pause';
  timer = setInterval(() => { $('at').value = String(Number($('at').value) + step); moment(); if (Number($('at').value) >= Number($('at').max)) pause(); }, 50);
};

// ---- Events and zones

const WORDS = { speeding: 'was speeding', entered: 'entered', left: 'left', offline: 'went quiet', online: 'is back', 'trip ended': 'finished a trip' };
function drawEvents() {
  // Newest by when it happened: a device that catches up tells of things that are long past.
  $('events').replaceChildren(...[...events].sort((a, b) => b.at - a.at).slice(0, 20).map(e => el('li', {}, el('time', { className: 'quiet' }, clock(e.at)),
    el('span', { className: ['speeding', 'offline'].includes(e.kind) ? 'alert' : '' }, `${e.name} ${WORDS[e.kind]}`), ' ', ['entered', 'left'].includes(e.kind) ? e.detail : el('span', { className: 'quiet' }, e.detail))));
  if (!events.length) $('events').append(el('li', { className: 'quiet' }, 'Nothing yet.'));
}

function drawZones(zones) {
  zoneLayer.clearLayers();
  for (const z of zones) {
    const style = { color: '#6a4ce2', weight: 2, fillOpacity: .08 };
    (z.shape.kind === 'circle' ? L.circle([z.shape.lat, z.shape.lon], { ...style, radius: z.shape.radius }) : L.polygon(z.shape.points.map(p => [p.lat, p.lon]), style))
      .bindTooltip(el('span', {}, z.name)).addTo(zoneLayer);
  }
  $('zones').replaceChildren(...zones.map(z => el('li', {}, el('span', {}, z.name), el('button', { type: 'button', title: `Remove ${z.name}`, onclick: () => api('DELETE', `zones/${z.id}`) }, 'Remove'))));
}

let sketch;
const form = $('zone'), save = form.querySelector('button');
function drawing(on) {
  form.hidden = !on;
  $('draw').hidden = on;
  sketch?.remove();
  sketch = undefined;
  save.disabled = true;
  $('zone-error').textContent = '';
}
$('draw').onclick = () => drawing(true);
$('cancel').onclick = () => drawing(false);
map.on('click', e => {
  if (form.hidden) return;
  sketch?.remove();
  sketch = L.circle(e.latlng, { radius: Number(form.elements.radius.value), color: '#6a4ce2', dashArray: '6' }).addTo(map);
  save.disabled = false;
});
form.elements.radius.oninput = () => sketch?.setRadius(Number(form.elements.radius.value));
form.onsubmit = async e => {
  e.preventDefault();
  try {
    const { lat, lng } = sketch.getLatLng();
    await api('POST', 'zones', { name: form.elements.name.value, shape: { kind: 'circle', lat, lon: lng, radius: Number(form.elements.radius.value) } });
    form.reset();
    drawing(false);
  } catch (error) { $('zone-error').textContent = error.message; }
};

$('enter').onsubmit = e => { e.preventDefault(); $('refused').textContent = ''; token = new FormData($('enter')).get('token'); connect(); };
if (token) connect();
