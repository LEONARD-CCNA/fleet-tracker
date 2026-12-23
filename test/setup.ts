import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';

export const TOKEN = 'dispatcher-token';
export const START = Date.parse('2027-01-10T08:00:00+03:00');

/** The program on a free port, with an empty database and a clock that the test moves. */
export async function program(t: TestContext) {
  const db = open(':memory:');
  const clock = { now: START };
  const app = createApp(db, TOKEN, () => clock.now);
  await new Promise<void>(done => app.server.listen(0, '127.0.0.1', done));
  t.after(() => { app.stop(); app.server.closeAllConnections(); db.close(); });
  const port = (app.server.address() as AddressInfo).port;
  async function call(method: string, path: string, body?: unknown, key = TOKEN): Promise<{ status: number; body: any }> {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${key}` }, ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    const text = await r.text();
    return { status: r.status, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text };
  }
  return { ...app, db, clock, port, call };
}

/** Metres north and east of the city, as degrees. */
export const at = (north: number, east = 0) => ({ lat: -1.28 + north / 111_195.08, lon: 36.82 + east / (111_195.08 * Math.cos(1.28 * Math.PI / 180)) });
