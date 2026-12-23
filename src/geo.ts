/** Distances and shapes on the ground. Everything is in degrees and metres. */
export interface Place { lat: number; lon: number }
export type Shape = { kind: 'circle'; lat: number; lon: number; radius: number } | { kind: 'polygon'; points: Place[] };

const EARTH = 6_371_008.8;
const rad = (degrees: number) => degrees * Math.PI / 180;

export function metres(a: Place, b: Place): number {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Which way b is from a, in degrees clockwise from north. */
export function bearing(a: Place, b: Place): number {
  const d = rad(b.lon - a.lon);
  const y = Math.sin(d) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(d);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

/** A flat map around one place: right for a city, where the curve of the earth hardly shows. */
function flat(origin: Place) {
  const k = EARTH * Math.PI / 180;
  // The shorter way round, so that shapes across the 180th meridian work.
  return (p: Place): [number, number] => [(((p.lon - origin.lon + 540) % 360) - 180) * k * Math.cos(rad(origin.lat)), (p.lat - origin.lat) * k];
}

function toSegment(x: number, y: number, [ax, ay]: [number, number], [bx, by]: [number, number]): number {
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

/** How far a place is outside a shape. Below zero, it's inside. */
export function outside(shape: Shape, p: Place): number {
  if (shape.kind === 'circle') return metres(shape, p) - shape.radius;
  const points = shape.points.map(flat(p)); // so that p is at 0, 0
  let inside = false, near = Infinity;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i]!, b = points[j]!;
    if (a[1] > 0 !== b[1] > 0 && 0 < (b[0] - a[0]) * -a[1] / (b[1] - a[1]) + a[0]) inside = !inside;
    near = Math.min(near, toSegment(0, 0, a, b));
  }
  return inside ? -near : near;
}

/** Leaves out points that hardly change the line (Douglas-Peucker), so that a day of driving can be sent and drawn fast. */
export function simplify<T extends Place>(line: T[], tolerance: number): T[] {
  if (line.length < 3) return line;
  const xy = line.map(flat(line[0]!));
  const keep = new Uint8Array(line.length);
  keep[0] = keep[line.length - 1] = 1;
  const todo: [number, number][] = [[0, line.length - 1]]; // a list and not recursion: a long straight line would go very deep
  for (let next; (next = todo.pop());) {
    const [from, to] = next;
    let far = tolerance, at = -1;
    for (let i = from + 1; i < to; i++) {
      const d = toSegment(...xy[i]!, xy[from]!, xy[to]!);
      if (d > far) { far = d; at = i; }
    }
    if (at > 0) { keep[at] = 1; todo.push([from, at], [at, to]); }
  }
  return line.filter((_, i) => keep[i]);
}
