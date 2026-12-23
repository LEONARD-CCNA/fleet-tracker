import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { open } from '../src/db.ts';
import { Fleet, type FleetEvent } from '../src/fleet.ts';
import { at, START } from './setup.ts';

function fleet(t: TestContext) {
  const db = open(':memory:');
  t.after(() => db.close());
  const clock = { now: START };
  const f = new Fleet(db, () => clock.now);
  const events: FleetEvent[] = [];
  f.on('event', e => events.push(e));
  const { id } = f.add('Van 1', 'KDA 101A', 80).vehicle;
  let where = 0;
  /** Drives north at a speed for some seconds, reporting every `every`. */
  const drive = (speed: number, seconds: number, every = 10) => {
    for (let s = 0; s < seconds; s += every) {
      clock.now += every * 1000;
      where += speed / 3.6 * every;
      f.report(id, [{ ...at(where), at: clock.now, speed }]);
    }
  };
  return { db, f, id, clock, events, drive, kinds: () => events.map(e => `${e.kind} ${e.detail}`.trim()) };
}
const all = [0, Number.MAX_SAFE_INTEGER] as const;

test('a trip runs from setting off to the last movement before a long stop', t => {
  const { f, id, drive, clock, kinds } = fleet(t);
  drive(0, 60);
  assert.equal(f.get(id).status, 'stopped');
  drive(36, 600);
  assert.equal(f.get(id).status, 'moving');
  assert.equal(f.get(id).trip!.metres, 6000);
  drive(0, 240); // traffic lights, and a long queue
  assert.equal(f.trips(id, ...all).length, 1);
  drive(72, 300);
  drive(0, 300);
  const [trip] = f.trips(id, ...all);
  assert.deepEqual(trip, { id: 1, started: START + 60_000, ended: START + 1_200_000, metres: 12_000, top: 72 });
  assert.deepEqual(kinds(), ['trip ended 12.0 km in 19 min']);
  assert.equal(f.get(id).trip, null);
  clock.now += 60_000;
  drive(36, 60);
  assert.equal(f.trips(id, ...all).length, 2);
  assert.equal(f.trips(id, START, START + 100_000).length, 1);
});

test('a parked car whose GPS wanders goes nowhere', t => {
  const { f, id, clock } = fleet(t);
  for (let i = 0; i < 500; i++) {
    clock.now += 10_000;
    f.report(id, [{ ...at(8 * Math.sin(i * 7), 8 * Math.cos(i * 3)), at: clock.now, speed: 0 }]);
  }
  assert.equal(f.trips(id, ...all).length, 0);
});

test('a short shuffle is not a trip', t => {
  const { f, id, drive, kinds } = fleet(t);
  drive(0, 10);
  drive(10, 20);
  drive(0, 400);
  assert.equal(f.trips(id, ...all).length, 0);
  assert.deepEqual(kinds(), []);
});

test('silence is noticed once, and so is coming back', t => {
  const { f, id, clock, drive, kinds, events } = fleet(t);
  drive(36, 60);
  f.tick();
  assert.deepEqual(kinds(), []);
  clock.now += 120_000;
  f.tick(); f.tick();
  assert.equal(f.get(id).status, 'offline');
  assert.deepEqual(kinds(), ['offline']);
  assert.ok(f.get(id).trip, 'the trip may still be going on');
  clock.now += 13 * 60_000;
  f.tick();
  assert.equal(f.trips(id, ...all)[0]!.ended, START + 60_000);
  drive(36, 10);
  assert.deepEqual(kinds().at(-1), 'online');
  assert.equal(f.trips(id, ...all).length, 2);
  assert.equal(events.at(-1)!.at, clock.now);
});

test('speeding has to last, and is told once each time', t => {
  const { drive, kinds } = fleet(t);
  drive(80, 60);
  drive(95, 5, 5);
  drive(78, 10);
  assert.deepEqual(kinds(), []);
  drive(95, 60);
  assert.deepEqual(kinds(), ['speeding 95 km/h, limit 80']);
  drive(70, 10);
  drive(90, 20);
  assert.equal(kinds().length, 2);
});

test('zones are entered at the line and left a little past it', t => {
  const { f, id, clock, kinds } = fleet(t);
  const go = (north: number) => { clock.now += 60_000; f.report(id, [{ ...at(north), at: clock.now, speed: 0 }]); };
  f.addZone('Depot', { kind: 'circle', ...at(0), radius: 100 });
  go(300);
  go(90);
  for (let i = 0; i < 20; i++) go(100 + (i % 2 ? 9 : -9)); // parked right on the line
  assert.deepEqual(kinds(), ['entered Depot']);
  assert.deepEqual(f.get(id).zones, ['Depot']);
  go(140);
  go(150);
  assert.deepEqual(kinds(), ['entered Depot', 'left Depot']);
  const market = f.addZone('Market', { kind: 'circle', ...at(150), radius: 50 });
  assert.deepEqual(f.get(id).zones, ['Market'], 'it was there before the zone was');
  assert.equal(kinds().length, 2);
  f.removeZone(market.id);
  assert.deepEqual(f.get(id).zones, []);
  f.addZone('Other', { kind: 'circle', ...at(5000), radius: 50 });
  assert.deepEqual(f.get(id).zones, []);
  assert.throws(() => f.addZone('Other', { kind: 'circle', ...at(0), radius: 50 }), /already/);
});

test('reports that repeat, come late or make no sense', t => {
  const { db, f, id, clock, drive } = fleet(t);
  drive(36, 100);
  const before = f.get(id);
  const p = { ...at(500), at: clock.now - 50_000, speed: 36 };
  assert.deepEqual(f.report(id, [p, p]), { taken: 0, late: 0, ignored: 2 }, 'known already');
  assert.deepEqual(f.report(id, [{ ...p, at: p.at + 1 }]), { taken: 0, late: 1, ignored: 0 }, 'late, so only for the track');
  assert.deepEqual(f.report(id, [{ ...p, at: clock.now + 3_600_000 }, { ...p, at: 0 }]), { taken: 0, late: 0, ignored: 2 }, 'next hour, and 1970');
  assert.deepEqual(f.get(id), before);
  // One wild reading is dropped. Several that agree with each other mean that the vehicle really is there.
  clock.now += 1000;
  assert.deepEqual(f.report(id, [{ ...at(90_000), at: clock.now, speed: 36 }]), { taken: 0, late: 0, ignored: 1 });
  drive(36, 10);
  assert.ok(f.get(id).trip!.metres < 1200);
  const far = Array.from({ length: 4 }, (_, i) => ({ ...at(90_000 + i), at: clock.now + 1000 * (i + 1), speed: 0 }));
  clock.now += 5000;
  assert.deepEqual(f.report(id, far), { taken: 2, late: 0, ignored: 2 });
  assert.equal((db.prepare('SELECT count(*) AS n FROM points').get() as { n: number }).n, 10 + 1 + 1 + 2);
});

test('speed and direction are worked out when the device does not give them', t => {
  const { f, id, clock } = fleet(t);
  f.report(id, [{ ...at(0), at: clock.now - 20_000 }, { ...at(0, 200), at: clock.now - 10_000 }]);
  const { speed, heading } = f.get(id).last!;
  assert.deepEqual([speed, heading], [72, 90]);
});

test('a restart forgets nothing', t => {
  const { db, f, id, clock, drive } = fleet(t);
  f.addZone('Road', { kind: 'circle', ...at(0), radius: 50_000 });
  drive(36, 100);
  const again = new Fleet(db, () => clock.now);
  assert.deepEqual(again.get(id), f.get(id));
  assert.deepEqual(again.get(id).zones, ['Road']);
  const events: string[] = [];
  again.on('event', e => events.push(e.kind));
  clock.now += 10_000;
  again.report(id, [{ ...at(1100), at: clock.now, speed: 36 }]);
  assert.deepEqual(events, [], 'it does not enter the zone again');
  assert.equal(again.get(id).trip!.metres, 1000); // the first point only says where it began
});

test('a batch that fails leaves nothing half done', t => {
  const { f, id, clock, drive } = fleet(t);
  drive(36, 50);
  const before = f.get(id);
  assert.throws(() => f.report(id, [{ ...at(600), at: clock.now - 1 + 10, speed: 36 }, { lat: NaN, lon: 36, at: clock.now + 20, speed: 1 }]));
  assert.deepEqual(f.get(id), before);
});

test('old history is thrown away, and a removed vehicle leaves nothing', t => {
  const { db, f, id, clock, drive } = fleet(t);
  drive(36, 100); drive(0, 310);
  assert.equal(f.track(id, 0, clock.now, 5).recorded, 41);
  assert.equal(f.track(id, 0, clock.now, 5).points.length, 2);
  clock.now += 91 * 86_400_000;
  f.tidy();
  for (const table of ['points', 'trips', 'events']) assert.equal((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
  f.remove(id);
  assert.throws(() => f.get(id), /no vehicle/);
});
