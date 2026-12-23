import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bearing, metres, outside, simplify, type Shape } from '../src/geo.ts';
import { at } from './setup.ts';

const near = (got: number, want: number, by: number) => assert.ok(Math.abs(got - want) <= by, `${got} is not within ${by} of ${want}`);

test('distances', () => {
  near(metres({ lat: 0, lon: 0 }, { lat: 1, lon: 0 }), 111_195, 1);
  near(metres({ lat: -1.2921, lon: 36.8219 }, { lat: -4.0435, lon: 39.6682 }), 440_000, 2000); // Nairobi to Mombasa
  near(metres({ lat: 10, lon: 179.999 }, { lat: 10, lon: -179.999 }), 219, 1);
  assert.equal(metres(at(5), at(5)), 0);
  near(metres(at(0), at(300, 400)), 500, 0.1);
});

test('directions', () => {
  for (const [north, east, want] of [[1, 0, 0], [1, 1, 45], [0, 1, 90], [-1, 0, 180], [0, -1, 270]] as const) near(bearing(at(0), at(north * 100, east * 100)), want, 0.1);
});

test('how far outside a shape', () => {
  const circle: Shape = { kind: 'circle', ...at(0), radius: 100 };
  near(outside(circle, at(0)), -100, 0.1);
  near(outside(circle, at(0, 130)), 30, 0.1);
  // An L: a square with its top right quarter missing.
  const l: Shape = { kind: 'polygon', points: [at(0, 0), at(0, 200), at(100, 200), at(100, 100), at(200, 100), at(200, 0)] };
  near(outside(l, at(50, 50)), -50, 0.1);
  near(outside(l, at(150, 150)), 50, 0.1);
  near(outside(l, at(-30, 100)), 30, 0.1);
  near(outside(l, at(230, 240)), Math.hypot(130, 40), 0.1);
  assert.ok(outside({ ...l, points: l.points.toReversed() }, at(50, 50)) < 0, 'either way round');
  const dateline: Shape = { kind: 'polygon', points: [{ lat: -1, lon: 179 }, { lat: 1, lon: 179 }, { lat: 1, lon: -179 }, { lat: -1, lon: -179 }] };
  assert.ok(outside(dateline, { lat: 0, lon: -179.5 }) < 0 && outside(dateline, { lat: 0, lon: 170 }) > 0);
});

test('a simpler line stays close to the real one', () => {
  const line = Array.from({ length: 5000 }, (_, i) => at(i * 10, 200 * Math.sin(i / 60) + (i % 2)));
  const less = simplify(line, 5);
  assert.ok(less.length < 600, `${less.length} points`);
  assert.equal(less[0], line[0]);
  assert.equal(less.at(-1), line.at(-1));
  // Every point left out has to be within the tolerance of the line that's left.
  let j = 0;
  for (const p of line) {
    if (p === less[j + 1]) j++;
    const a = less[j]!, b = less[j + 1] ?? a;
    assert.ok(outside({ kind: 'polygon', points: [a, b, a] }, p) <= 5.1);
  }
  assert.equal(simplify(Array.from({ length: 100_000 }, (_, i) => at(i)), 1).length, 2);
  assert.equal(simplify([at(0)], 5).length, 1);
});
