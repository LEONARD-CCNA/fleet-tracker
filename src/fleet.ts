import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { transaction } from './db.ts';
import { bearing, metres, outside, simplify, type Place, type Shape } from './geo.ts';
import { Problem } from './problem.ts';

export interface Point extends Place { at: number; speed: number; heading: number }
export type Kind = 'speeding' | 'entered' | 'left' | 'offline' | 'online' | 'trip ended';
export interface FleetEvent extends Place { id: number; vehicle: number; name: string; at: number; kind: Kind; detail: string }
export interface Zone { id: number; name: string; shape: Shape }
export interface Trip { id: number; started: number; ended: number | null; metres: number; top: number }

export interface Vehicle {
  id: number;
  name: string;
  plate: string;
  speedLimit: number;
  status: 'moving' | 'stopped' | 'offline' | 'new';
  last: Point | null;
  zones: string[];
  trip: { started: number; metres: number; top: number } | null;
}

export interface Settings {
  /** Slower than this is standing still: a parked GPS wanders. km/h */
  moving: number;
  /** A stop this long ends a trip. ms */
  tripStop: number;
  /** Silence this long means offline. ms */
  offline: number;
  /** Silence this long during a trip ends it. ms */
  tripGap: number;
  /** Speeding has to last this long, so that one bad reading isn't an alert. ms */
  speeding: number;
  /** How far outside a zone counts as having left it. metres */
  zoneMargin: number;
  /** Faster than this between two points, the GPS is wrong. km/h */
  impossible: number;
  /** Points, trips and events are kept this long. ms */
  keep: number;
}

export const USUAL: Settings = { moving: 5, tripStop: 5 * 60_000, offline: 2 * 60_000, tripGap: 15 * 60_000, speeding: 10_000, zoneMargin: 30, impossible: 250, keep: 90 * 86_400_000 };

/** What has to be remembered about a vehicle to make sense of its next report. */
interface State {
  last?: Point;
  /** When the vehicle was last seen moving, and where. */
  moved?: Point;
  trip?: { id: number; started: number; metres: number; top: number };
  inside?: number[];
  /** Since when it has been over the limit, and whether that's been reported. */
  over?: { since: number; told: boolean };
  /** How many points in a row were thrown away as impossible. */
  jumps?: number;
  /** When a report last arrived, by our clock and not the device's. */
  heard?: number;
  offline?: boolean;
}

interface Row { id: number; name: string; plate: string; speed_limit: number; state: string }
interface Live { row: Row; state: State }

const hash = (key: string) => createHash('sha256').update(key).digest('hex');

/** Emits 'vehicle' with an id when something about it changed, 'event' with a FleetEvent, 'zones', and 'removed' with an id. */
export class Fleet extends EventEmitter<{ vehicle: [number]; event: [FleetEvent]; zones: []; removed: [number] }> {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly settings: Settings;
  private readonly live = new Map<number, Live>();
  private zoneList: Zone[] = [];
  private readonly savePoint: StatementSync;
  private readonly saveState: StatementSync;

  constructor(db: DatabaseSync, now: () => number = Date.now, settings: Settings = USUAL) {
    super();
    this.db = db;
    this.now = now;
    this.settings = settings;
    this.savePoint = db.prepare('INSERT INTO points (vehicle, at, lat, lon, speed, heading) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
    this.saveState = db.prepare('UPDATE vehicles SET state = ? WHERE id = ?');
    for (const row of db.prepare('SELECT id, name, plate, speed_limit, state FROM vehicles').all() as unknown as Row[]) this.live.set(row.id, { row, state: JSON.parse(row.state) as State });
    this.loadZones();
  }

  // ---- Vehicles

  add(name: string, plate: string, speedLimit: number): { vehicle: Vehicle; key: string } {
    if (this.db.prepare('SELECT 1 FROM vehicles WHERE name = ?').get(name)) throw new Problem(409, `There's already a vehicle named ${name}.`);
    const key = 'fl_' + randomBytes(24).toString('base64url');
    const { lastInsertRowid } = this.db.prepare('INSERT INTO vehicles (name, plate, key, speed_limit) VALUES (?, ?, ?, ?)').run(name, plate, hash(key), speedLimit);
    const id = Number(lastInsertRowid);
    this.live.set(id, { row: { id, name, plate, speed_limit: speedLimit, state: '{}' }, state: {} });
    this.emit('vehicle', id);
    return { vehicle: this.get(id), key };
  }

  remove(id: number): void {
    this.find(id);
    this.db.prepare('DELETE FROM vehicles WHERE id = ?').run(id);
    this.live.delete(id);
    this.emit('removed', id);
  }

  /** The vehicle a device's key belongs to. */
  byKey(key: string): number | undefined {
    return (this.db.prepare('SELECT id FROM vehicles WHERE key = ?').get(hash(key)) as { id: number } | undefined)?.id;
  }

  private find(id: number): Live {
    const v = this.live.get(id);
    if (!v) throw new Problem(404, `There's no vehicle ${id}.`);
    return v;
  }

  get(id: number): Vehicle {
    const { row, state } = this.find(id);
    return {
      id, name: row.name, plate: row.plate, speedLimit: row.speed_limit,
      status: !state.last ? 'new' : state.offline ? 'offline' : state.trip && state.last.speed >= this.settings.moving ? 'moving' : 'stopped',
      last: state.last ?? null,
      zones: this.zoneList.filter(z => state.inside?.includes(z.id)).map(z => z.name),
      trip: state.trip ? { started: state.trip.started, metres: Math.round(state.trip.metres), top: state.trip.top } : null,
    };
  }

  all(): Vehicle[] {
    return [...this.live.keys()].map(id => this.get(id)).sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---- Reports

  /**
   * Takes what a device sends: often one point, or many after it was out of reach. Devices repeat themselves when an
   * answer gets lost, and sometimes send old points after new ones, so both have to be harmless.
   */
  report(id: number, points: Omit<Point, 'heading' | 'speed'>[] & Partial<Point>[]): { taken: number; late: number; ignored: number } {
    const v = this.find(id);
    const before = structuredClone(v.state);
    const count = { taken: 0, late: 0, ignored: 0 };
    const events: FleetEvent[] = [];
    const now = this.now();
    try {
      transaction(this.db, () => {
        for (const p of [...points].sort((a, b) => a.at - b.at)) {
          if (p.at > now + 60_000 || p.at < now - this.settings.keep) { count.ignored++; continue; }
          const last = v.state.last;
          if (last && p.at <= last.at) {
            // Fills a gap in the track, but says nothing about where the vehicle is now.
            const added = this.savePoint.run(id, p.at, p.lat, p.lon, p.speed ?? 0, p.heading ?? 0).changes;
            added ? count.late++ : count.ignored++;
            continue;
          }
          const gone = last ? metres(last, p) : 0;
          const kmh = last ? gone / (p.at - last.at) * 3600 : 0;
          // Three in a row can't all be wrong: then it's the point before that was.
          if (last && gone > 200 && kmh > this.settings.impossible && (v.state.jumps = (v.state.jumps ?? 0) + 1) < 3) { count.ignored++; continue; }
          v.state.jumps = 0;
          const point: Point = { at: p.at, lat: p.lat, lon: p.lon, speed: round(p.speed ?? Math.min(kmh, this.settings.impossible)), heading: Math.round(p.heading ?? (last && gone > 10 ? bearing(last, p) : last?.heading ?? 0)) % 360 };
          this.savePoint.run(id, point.at, point.lat, point.lon, point.speed, point.heading);
          count.taken++;
          this.follow(v, point, events);
        }
        v.state.heard = now;
        if (v.state.offline && count.taken) {
          v.state.offline = false;
          events.push(this.note(v, v.state.last!, 'online', ''));
        }
        this.saveState.run(JSON.stringify(v.state), id);
      });
    } catch (e) {
      v.state = before; // the database went back, so memory has to as well
      throw e;
    }
    for (const e of events) this.emit('event', e);
    if (count.taken) this.emit('vehicle', id);
    return count;
  }

  /** Works out what a new point means: trips, zones and speeding. */
  private follow(v: Live, p: Point, events: FleetEvent[]): void {
    const s = v.state, set = this.settings;
    const last = s.last;
    if (s.trip && last && (p.at - last.at > set.tripGap || p.at - (s.moved ?? last).at >= set.tripStop)) this.endTrip(v, events);

    if (p.speed >= set.moving) {
      if (!s.trip) {
        // It set off from the last place it was seen standing, unless that was long ago or it has been towed since.
        const from = last && p.at - last.at <= set.tripStop ? last : p;
        const { lastInsertRowid } = this.db.prepare('INSERT INTO trips (vehicle, started) VALUES (?, ?)').run(v.row.id, from.at);
        s.trip = { id: Number(lastInsertRowid), started: from.at, metres: from === last ? metres(last, p) : 0, top: 0 };
      } else if (last) {
        s.trip.metres += metres(s.moved && last.speed < set.moving ? s.moved : last, p);
      }
      s.moved = p;
      s.trip.top = Math.max(s.trip.top, p.speed);
      this.db.prepare('UPDATE trips SET metres = ?, top = ? WHERE id = ?').run(s.trip.metres, s.trip.top, s.trip.id);
    }

    const inside = new Set(s.inside);
    for (const z of this.zoneList) {
      const far = outside(z.shape, p);
      // Entering counts at the line and leaving a little past it. Otherwise a vehicle parked on the line would come and go all day.
      if (!inside.has(z.id) && far <= 0) {
        inside.add(z.id);
        if (last) events.push(this.note(v, p, 'entered', z.name));
      } else if (inside.has(z.id) && far > set.zoneMargin) {
        inside.delete(z.id);
        events.push(this.note(v, p, 'left', z.name));
      }
    }
    s.inside = [...inside];

    if (p.speed <= v.row.speed_limit) delete s.over;
    else if (!s.over) s.over = { since: p.at, told: false };
    else if (!s.over.told && p.at - s.over.since >= set.speeding) {
      s.over.told = true;
      events.push(this.note(v, p, 'speeding', `${Math.round(p.speed)} km/h, limit ${v.row.speed_limit}`));
    }
    s.last = p;
  }

  private endTrip(v: Live, events: FleetEvent[]): void {
    const { trip, moved } = v.state;
    delete v.state.trip;
    if (!trip || !moved) return;
    // A few metres is a car being moved round the yard, or a GPS dreaming.
    if (trip.metres < 100) {
      this.db.prepare('DELETE FROM trips WHERE id = ?').run(trip.id);
      return;
    }
    this.db.prepare('UPDATE trips SET ended = ? WHERE id = ?').run(moved.at, trip.id);
    events.push(this.note(v, moved, 'trip ended', `${(trip.metres / 1000).toFixed(1)} km in ${Math.round((moved.at - trip.started) / 60_000)} min`));
  }

  /** Notices what doesn't happen: devices that have gone quiet. Called every few seconds. */
  tick(): void {
    const now = this.now();
    for (const [id, v] of this.live) {
      const quiet = now - (v.state.heard ?? now);
      if (!v.state.last) continue;
      const events: FleetEvent[] = [];
      if (!v.state.offline && quiet >= this.settings.offline) {
        v.state.offline = true;
        events.push(this.note(v, v.state.last, 'offline', ''));
      }
      if (v.state.trip && quiet >= this.settings.tripGap) this.endTrip(v, events);
      if (!events.length) continue;
      this.saveState.run(JSON.stringify(v.state), id);
      for (const e of events) this.emit('event', e);
      this.emit('vehicle', id);
    }
  }

  // ---- History

  private note(v: Live, p: Point, kind: Kind, detail: string): FleetEvent {
    const at = kind === 'offline' || kind === 'online' ? this.now() : p.at;
    const { lastInsertRowid } = this.db.prepare('INSERT INTO events (vehicle, at, kind, detail, lat, lon) VALUES (?, ?, ?, ?, ?, ?)').run(v.row.id, at, kind, detail, p.lat, p.lon);
    return { id: Number(lastInsertRowid), vehicle: v.row.id, name: v.row.name, at, kind, detail, lat: p.lat, lon: p.lon };
  }

  events(limit: number, before = Number.MAX_SAFE_INTEGER, vehicle?: number): FleetEvent[] {
    return (this.db.prepare(`SELECT e.id, e.vehicle, v.name, e.at, e.kind, e.detail, e.lat, e.lon FROM events e JOIN vehicles v ON v.id = e.vehicle
      WHERE e.id < ?1 AND (?2 IS NULL OR e.vehicle = ?2) ORDER BY e.id DESC LIMIT ?3`).all(before, vehicle ?? null, limit) as unknown as FleetEvent[]).map(e => ({ ...e }));
  }

  trips(id: number, from: number, to: number): Trip[] {
    this.find(id);
    return (this.db.prepare('SELECT id, started, ended, metres, top FROM trips WHERE vehicle = ? AND started < ? AND coalesce(ended, ?) >= ? ORDER BY started').all(id, to, Number.MAX_SAFE_INTEGER, from) as unknown as Trip[])
      .map(t => ({ ...t, metres: Math.round(t.metres) }));
  }

  /** Where a vehicle went. Points that hardly change the line are left out; `recorded` says how many there were. */
  track(id: number, from: number, to: number, tolerance: number): { recorded: number; points: Point[] } {
    this.find(id);
    const all = (this.db.prepare('SELECT at, lat, lon, speed, heading FROM points WHERE vehicle = ? AND at BETWEEN ? AND ? ORDER BY at LIMIT 200000').all(id, from, to) as unknown as Point[]).map(p => ({ ...p }));
    return { recorded: all.length, points: simplify(all, tolerance) };
  }

  /** Throws away what's too old. */
  tidy(): void {
    const old = this.now() - this.settings.keep;
    this.db.prepare('DELETE FROM points WHERE at < ?').run(old);
    this.db.prepare('DELETE FROM events WHERE at < ?').run(old);
    this.db.prepare('DELETE FROM trips WHERE ended < ?').run(old);
  }

  // ---- Zones

  zones(): Zone[] {
    return this.zoneList;
  }

  addZone(name: string, shape: Shape): Zone {
    if (this.db.prepare('SELECT 1 FROM zones WHERE name = ?').get(name)) throw new Problem(409, `There's already a zone named ${name}.`);
    const id = Number(this.db.prepare('INSERT INTO zones (name, shape) VALUES (?, ?)').run(name, JSON.stringify(shape)).lastInsertRowid);
    this.loadZones();
    // Vehicles already there haven't just arrived.
    for (const [vehicle, v] of this.live) {
      if (v.state.last && outside(shape, v.state.last) <= 0) {
        v.state.inside = [...v.state.inside ?? [], id];
        this.saveState.run(JSON.stringify(v.state), vehicle);
        this.emit('vehicle', vehicle);
      }
    }
    this.emit('zones');
    return { id, name, shape };
  }

  removeZone(id: number): void {
    if (!this.db.prepare('DELETE FROM zones WHERE id = ?').run(id).changes) throw new Problem(404, `There's no zone ${id}.`);
    this.loadZones();
    for (const [vehicle, v] of this.live) {
      if (!v.state.inside?.includes(id)) continue;
      v.state.inside = v.state.inside.filter(z => z !== id); // SQLite may give the number to a new zone
      this.saveState.run(JSON.stringify(v.state), vehicle);
      this.emit('vehicle', vehicle);
    }
    this.emit('zones');
  }

  private loadZones(): void {
    this.zoneList = (this.db.prepare('SELECT id, name, shape FROM zones ORDER BY name').all() as { id: number; name: string; shape: string }[]).map(z => ({ id: z.id, name: z.name, shape: JSON.parse(z.shape) as Shape }));
  }
}

const round = (n: number) => Math.round(n * 10) / 10;
