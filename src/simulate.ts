/**
 * Drives made-up vehicles around Nairobi, for trying out the map and for tests:
 *
 *   node src/simulate.ts [minutes of history to make first, usually 30] [seconds to run, usually without end]
 *
 * The routes are a few points along real roads, joined by straight lines, so they cut some corners.
 */
import { bearing, metres, type Place } from './geo.ts';

const base = process.env['FLEET_URL'] ?? 'http://localhost:8200';
const token = process.env['FLEET_TOKEN'] ?? '';
const history = Number(process.argv[2] ?? 30);
const seconds = Number(process.argv[3] ?? Infinity);

const route = (text: string): Place[] => text.trim().split(/\s+/).map(p => { const [lat, lon] = p.split(','); return { lat: Number(lat), lon: Number(lon) }; });
const THIKA_ROAD = route('-1.2841,36.8265 -1.2795,36.8262 -1.2745,36.8292 -1.2697,36.8372 -1.2638,36.8428 -1.2560,36.8487 -1.2486,36.8588 -1.2437,36.8683 -1.2345,36.8779 -1.2253,36.8851 -1.2190,36.8890 -1.2093,36.8985 -1.2009,36.9122 -1.1893,36.9238 -1.1816,36.9360');
const MOMBASA_ROAD = route('-1.2870,36.8283 -1.2925,36.8265 -1.2990,36.8290 -1.3048,36.8353 -1.3133,36.8437 -1.3205,36.8560 -1.3268,36.8690 -1.3300,36.8840 -1.3330,36.9020 -1.3345,36.9170 -1.3305,36.9255');
const WAIYAKI_WAY = route('-1.2820,36.8170 -1.2745,36.8118 -1.2705,36.8040 -1.2655,36.8010 -1.2640,36.7920 -1.2620,36.7800 -1.2605,36.7660 -1.2585,36.7520 -1.2560,36.7400 -1.2540,36.7250');
const NGONG_ROAD = route('-1.2925,36.8200 -1.2975,36.8110 -1.3000,36.7990 -1.3000,36.7880 -1.3000,36.7780 -1.3010,36.7650 -1.3060,36.7530 -1.3150,36.7400 -1.3200,36.7060');

const vehicles = [
  { name: 'Van 1', plate: 'KDA 101A', limit: 80, route: THIKA_ROAD, speed: 62, start: 0.05 },
  { name: 'Van 2', plate: 'KDB 202B', limit: 80, route: THIKA_ROAD.toReversed(), speed: 55, start: 0.3 },
  { name: 'Truck 1', plate: 'KCZ 303C', limit: 50, route: MOMBASA_ROAD, speed: 57, start: 0.1 },
  { name: 'Bike 1', plate: 'KMF 404D', limit: 60, route: WAIYAKI_WAY, speed: 42, start: 0.5 },
  { name: 'Bike 2', plate: 'KMF 505E', limit: 60, route: NGONG_ROAD, speed: 38, start: 0 },
  { name: 'Pickup', plate: 'KDC 606F', limit: 80, route: MOMBASA_ROAD.toReversed(), speed: 0, start: 0.6 },
];

const zones = [
  { name: 'Roysambu depot', shape: { kind: 'circle', lat: -1.2190, lon: 36.8890, radius: 700 } },
  { name: 'City centre', shape: { kind: 'polygon', points: route('-1.2790,36.8160 -1.2790,36.8290 -1.2880,36.8330 -1.2930,36.8270 -1.2900,36.8170') } },
];

async function call(path: string, body?: unknown, key = token): Promise<any> {
  const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${key}` }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  const answer: any = await r.json();
  if (!r.ok) throw new Error(answer.error);
  return answer;
}

/** The place some metres along a route, going back and forth for ever. */
function along(line: Place[], far: number): Place & { heading: number } {
  const parts = line.slice(1).map((p, i) => metres(line[i]!, p));
  const whole = parts.reduce((a, b) => a + b, 0);
  let left = far % (2 * whole);
  const back = left > whole;
  if (back) left = 2 * whole - left;
  let i = 0;
  while (i < parts.length - 1 && left > parts[i]!) left -= parts[i++]!;
  const a = line[i]!, b = line[i + 1]!, t = left / parts[i]!;
  return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t, heading: (bearing(a, b) + (back ? 180 : 0)) % 360 };
}

const length = (line: Place[]) => line.slice(1).reduce((n, p, i) => n + metres(line[i]!, p), 0);
const suffix = ((await call('/api/vehicles')) as unknown[]).length ? ` (${Date.now().toString(36).slice(-4)})` : '';
for (const z of zones) await call('/api/zones', z).catch(() => {}); // there from last time
const cars = await Promise.all(vehicles.map(async v => ({ ...v, far: v.start * length(v.route), key: (await call('/api/vehicles', { name: v.name + suffix, plate: v.plate, speedLimit: v.limit })).key as string })));
console.log(`Driving ${cars.length} vehicles. Stop with Ctrl+C.`);

const STEP = 2000;
const start = Date.now();
let ticks = 0;

/** Moves a car on and gives its next few points, ending at `end`. */
function drive(car: (typeof cars)[number], count: number, end: number) {
  return Array.from({ length: count }, (_, k) => {
    const speed = car.speed ? Math.max(0, car.speed + 14 * Math.sin((ticks + k) / 23 + car.start * 9)) : 0;
    car.far += speed / 3.6 * STEP / 1000;
    return { ...along(car.route, car.far), at: end - (count - 1 - k) * STEP, speed: Math.round(speed) };
  });
}

// History goes in large pieces, the way a real device catches up after it was out of reach.
for (let left = Math.floor(history * 60_000 / STEP); left > 0;) {
  const count = Math.min(500, left);
  left -= count;
  await Promise.all(cars.map(car => call('/api/report', { points: drive(car, count, start - STEP - left * STEP) }, car.key)));
  ticks += count;
}
while (Date.now() - start < seconds * 1000) {
  await Promise.all(cars.map(car => call('/api/report', { points: drive(car, 1, Date.now()) }, car.key).catch((e: Error) => console.error(`${car.name}: ${e.message}`))));
  ticks++;
  await new Promise(r => setTimeout(r, STEP));
}
