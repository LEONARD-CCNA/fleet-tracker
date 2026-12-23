import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, program, START } from './setup.ts';

test('vehicles report with their own key, dispatchers look with the token', async t => {
  const p = await program(t);
  const made = await p.call('POST', '/api/vehicles', { name: 'Van', plate: 'KDA 1A' });
  assert.equal(made.status, 201);
  assert.equal(made.body.vehicle.speedLimit, 80);
  const { key, vehicle: { id } } = made.body;
  assert.equal((await p.call('POST', '/api/vehicles', { name: 'Van', plate: 'KDA 1A' })).status, 409);
  assert.equal((await p.call('POST', '/api/report', at(0))).status, 401, 'the token is not a key');
  assert.equal((await p.call('GET', '/api/vehicles', undefined, key)).status, 401, 'a key is not the token');
  assert.equal((await p.call('GET', '/api/vehicles', undefined, 'x')).status, 401);

  const points = Array.from({ length: 200 }, (_, i) => ({ ...at(i * 100), at: new Date(START - 2_000_000 + i * 5000).toISOString(), speed: 72 }));
  assert.deepEqual((await p.call('POST', '/api/report', { points }, key)).body, { taken: 200, late: 0, ignored: 0 });
  assert.deepEqual((await p.call('POST', '/api/report', { points }, key)).body, { taken: 0, late: 0, ignored: 200 }, 'sent again because the answer got lost');
  const track = (await p.call('GET', `/api/vehicles/${id}/track`)).body;
  assert.deepEqual([track.recorded, track.points.length], [200, 2]);
  assert.equal((await p.call('GET', `/api/vehicles/${id}/track?tolerance=0`)).body.points.length > 2, true);
  assert.equal((await p.call('GET', `/api/vehicles/${id}/trips`)).body.length, 1);
  assert.equal((await p.call('GET', `/api/vehicles/${id}/trips?to=2020-01-01`)).body.length, 0);
  assert.equal((await p.call('GET', `/api/vehicles/${id}`)).body.last.speed, 72);
  assert.deepEqual((await p.call('GET', '/health')).body, { ok: true, vehicles: 1, maps: 0 });
  assert.equal((await p.call('DELETE', `/api/vehicles/${id}`)).status, 204);
  assert.equal((await p.call('POST', '/api/report', at(0), key)).status, 401);
});

test('events come newest first, in pages', async t => {
  const p = await program(t);
  const { key, vehicle } = (await p.call('POST', '/api/vehicles', { name: 'Van', plate: 'KDA 1A' })).body;
  await p.call('POST', '/api/zones', { name: 'Depot', shape: { kind: 'circle', ...at(0), radius: 100 } });
  for (let i = 0; i < 6; i++) { p.clock.now += 60_000; await p.call('POST', '/api/report', { ...at(i % 2 ? 0 : 500), speed: 0 }, key); }
  const first = (await p.call('GET', '/api/events?limit=2')).body;
  assert.deepEqual(first.map((e: { kind: string }) => e.kind), ['entered', 'left']);
  assert.equal((await p.call('GET', `/api/events?before=${first[1].id}`)).body.length, 3);
  assert.equal((await p.call('GET', `/api/events?vehicle=${vehicle.id + 1}`)).body.length, 0);
});

test('bad input is refused with a reason', async t => {
  const p = await program(t);
  const { key } = (await p.call('POST', '/api/vehicles', { name: 'Van', plate: 'KDA 1A' })).body;
  for (const [body, why] of [
    [{}, /lat/], [{ lat: 91, lon: 0 }, /lat/], [{ lat: '1', lon: 0 }, /lat/], [{ lat: 1, lon: 181 }, /lon/], [{ ...at(0), at: 'noon' }, /at has/], [{ ...at(0), speed: -1 }, /speed/],
    [{ ...at(0), heading: 400 }, /heading/], [{ points: [] }, /points/], [{ points: [null] }, /lat/], [{ points: 5 }, /points/], ['{', /JSON/], ['[]', /JSON/],
  ] as [unknown, RegExp][]) {
    const r = await p.call('POST', '/api/report', body, key);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.body.error, why);
  }
  assert.equal((await p.call('POST', '/api/report', { points: Array.from({ length: 1001 }, () => at(0)) }, key)).status, 400);
  assert.equal((await p.call('POST', '/api/report', 'x'.repeat(300_000), key)).status, 413);
  for (const shape of [undefined, {}, { kind: 'circle', ...at(0), radius: 1 }, { kind: 'polygon', points: [at(0), at(1)] }]) assert.equal((await p.call('POST', '/api/zones', { name: 'Z', shape })).status, 400);
  assert.equal((await p.call('POST', '/api/vehicles', { name: ' ', plate: 'x' })).status, 400);
  for (const path of ['/api/vehicles/abc', '/api/vehicles/9', '/api/nothing', '/api/vehicles/1/track/more', '/nothing', '/../package.json', '/constructor']) assert.equal((await p.call('GET', path)).status, 404, path);
  assert.equal((await p.call('GET', '/api/events?limit=0')).status, 400);
  for (const path of ['/', '/app.js', '/leaflet.js']) assert.equal((await p.call('GET', path)).status, 200);
});
