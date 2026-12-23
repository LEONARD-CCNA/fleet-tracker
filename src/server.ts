import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { Fleet, USUAL, type Settings } from './fleet.ts';
import type { Place, Shape } from './geo.ts';
import { LiveMaps } from './live.ts';
import { Problem } from './problem.ts';
import { WebSocket } from './websocket.ts';

const root = new URL('../', import.meta.url);
const file = (path: string, type: string) => ({ body: readFileSync(new URL(path, root)), type });
const FILES: Record<string, { body: Buffer; type: string }> = {
  '/': file('public/index.html', 'text/html; charset=utf-8'),
  '/app.js': file('public/app.js', 'text/javascript; charset=utf-8'),
  '/style.css': file('public/style.css', 'text/css; charset=utf-8'),
  '/leaflet.js': file('node_modules/leaflet/dist/leaflet.js', 'text/javascript; charset=utf-8'),
  '/leaflet.css': file('node_modules/leaflet/dist/leaflet.css', 'text/css; charset=utf-8'),
};
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // OpenStreetMap's servers ask to be told which site is showing their map.
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
};

export interface App { server: Server; fleet: Fleet; live: LiveMaps; stop: () => void }

export function createApp(db: DatabaseSync, token: string, now: () => number = Date.now, settings: Settings = USUAL): App {
  const fleet = new Fleet(db, now, settings);
  const digest = (text: string) => createHash('sha256').update(text).digest();
  const expected = digest(token);
  const allowed = (given: string) => timingSafeEqual(digest(given), expected);
  const live = new LiveMaps(fleet, allowed);
  const timers = [setInterval(() => fleet.tick(), 5000), setInterval(() => fleet.tidy(), 3_600_000)];

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL('http://unused' + (req.url?.startsWith('/') ? req.url : '/'));
    const path = url.pathname;
    if (Object.hasOwn(FILES, path) && (req.method === 'GET' || req.method === 'HEAD')) {
      const { body, type } = FILES[path]!;
      res.writeHead(200, { ...HEADERS, 'Content-Type': type, 'Cache-Control': 'no-cache' }).end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    if (path === '/health') return json(res, 200, { ok: true, vehicles: fleet.all().length, maps: live.count });
    const key = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';

    if (`${req.method} ${path}` === 'POST /api/report') {
      const vehicle = key ? fleet.byKey(key) : undefined;
      if (vehicle === undefined) throw new Problem(401, "This needs the vehicle's own key.");
      return json(res, 200, fleet.report(vehicle, readPoints(await read(req, 256_000), now())));
    }

    if (!path.startsWith('/api/')) throw new Problem(404, 'There is nothing here.');
    if (!key || !allowed(key)) throw new Problem(401, "This needs the dispatcher's token.");
    const [, , kind, idText, part, ...rest] = path.split('/');
    const id = Number(idText);
    const route = `${req.method} ${kind}${idText === undefined ? '' : '/:id'}${part === undefined ? '' : '/' + part}`;
    if (rest.length || (idText !== undefined && !Number.isInteger(id))) throw new Problem(404, 'There is nothing here.');
    const number = (name: string, usual: number, least: number, most: number) => {
      const given = url.searchParams.get(name);
      const n = given === null ? usual : Number(given);
      if (!(n >= least && n <= most)) throw new Problem(400, `${name} has to be from ${least} to ${most}.`);
      return n;
    };
    const time = (name: string, usual: number) => {
      const given = url.searchParams.get(name);
      const at = given === null ? usual : Date.parse(given);
      if (Number.isNaN(at)) throw new Problem(400, `${name} has to be a time like 2027-01-31T08:00:00+03:00.`);
      return at;
    };
    switch (route) {
      case 'GET vehicles': return json(res, 200, fleet.all());
      case 'POST vehicles': {
        const b = await read(req);
        return json(res, 201, fleet.add(text(b, 'name', 60), text(b, 'plate', 20), limits(b['speedLimit'] ?? 80, 'speedLimit', 5, 200)));
      }
      case 'GET vehicles/:id': return json(res, 200, fleet.get(id));
      case 'DELETE vehicles/:id': fleet.remove(id); return void res.writeHead(204, HEADERS).end();
      case 'GET vehicles/:id/track': return json(res, 200, fleet.track(id, time('from', now() - 86_400_000), time('to', now()), number('tolerance', 5, 0, 1000)));
      case 'GET vehicles/:id/trips': return json(res, 200, fleet.trips(id, time('from', now() - 86_400_000), time('to', now())));
      case 'GET zones': return json(res, 200, fleet.zones());
      case 'POST zones': {
        const b = await read(req);
        return json(res, 201, fleet.addZone(text(b, 'name', 60), readShape(b['shape'])));
      }
      case 'DELETE zones/:id': fleet.removeZone(id); return void res.writeHead(204, HEADERS).end();
      case 'GET events': return json(res, 200, fleet.events(number('limit', 50, 1, 500), number('before', Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER), url.searchParams.has('vehicle') ? number('vehicle', 0, 1, Number.MAX_SAFE_INTEGER) : undefined));
    }
    throw new Problem(404, `There's no ${req.method} ${path.slice(0, 100)}.`);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (e instanceof Problem) return json(res, e.status, { error: e.message });
      console.error(`${req.method} ${req.url}:`, e);
      json(res, 500, { error: 'Something went wrong here. It has been logged.' });
    });
  });
  server.on('upgrade', (req, stream, head) => {
    if (req.url !== '/live') return void stream.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    const socket = WebSocket.accept(req, stream, head);
    if (socket) live.add(socket);
  });
  const stop = () => { timers.forEach(clearInterval); live.stop(); server.close(); server.closeIdleConnections(); };
  return { server, fleet, live, stop };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
}

type Body = Record<string, unknown>;

async function read(req: IncomingMessage, most = 64_000): Promise<Body> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    if ((size += part.length) > most) throw new Problem(413, 'That is too much to send at once.');
    parts.push(part);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Body;
  } catch { /* fall through */ }
  throw new Problem(400, 'The body has to be a JSON object.');
}

function text(b: Body, name: string, most: number): string {
  const value = b[name];
  if (typeof value !== 'string' || !value.trim() || value.length > most) throw new Problem(400, `${name} has to be 1 to ${most} characters.`);
  return value.trim();
}

function limits(value: unknown, name: string, least: number, most: number): number {
  if (typeof value !== 'number' || !(value >= least && value <= most)) throw new Problem(400, `${name} has to be a number from ${least} to ${most}.`);
  return value;
}

const readPlace = (value: unknown): Place => {
  const b = (typeof value === 'object' && value !== null ? value : {}) as Body;
  return { lat: limits(b['lat'], 'lat', -90, 90), lon: limits(b['lon'], 'lon', -180, 180) };
};

/** One point, or { points: [...] }. `at` is a time as text or in milliseconds; without it, now. */
function readPoints(body: Body, now: number) {
  const list = 'points' in body ? body['points'] : [body];
  if (!Array.isArray(list) || !list.length || list.length > 1000) throw new Problem(400, 'points has to be a list of 1 to 1000 points.');
  return list.map((value: unknown) => {
    const place = readPlace(value);
    const b = value as Body;
    const at = b['at'] === undefined ? now : typeof b['at'] === 'string' ? Date.parse(b['at']) : b['at'];
    if (typeof at !== 'number' || !Number.isFinite(at)) throw new Problem(400, 'at has to be a time like 2027-01-31T08:00:00+03:00, or milliseconds since 1970.');
    return {
      ...place, at: Math.round(at),
      ...(b['speed'] !== undefined && b['speed'] !== null && { speed: limits(b['speed'], 'speed', 0, 500) }),
      ...(b['heading'] !== undefined && b['heading'] !== null && { heading: limits(b['heading'], 'heading', 0, 360) }),
    };
  });
}

function readShape(value: unknown): Shape {
  const b = (typeof value === 'object' && value !== null ? value : {}) as Body;
  if (b['kind'] === 'circle') return { kind: 'circle', ...readPlace(b), radius: limits(b['radius'], 'radius', 20, 100_000) };
  if (b['kind'] === 'polygon' && Array.isArray(b['points']) && b['points'].length >= 3 && b['points'].length <= 500) return { kind: 'polygon', points: b['points'].map(readPlace) };
  throw new Problem(400, 'shape has to be a circle with lat, lon and radius, or a polygon with 3 to 500 points.');
}
