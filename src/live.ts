import type { Fleet } from './fleet.ts';
import type { WebSocket } from './websocket.ts';

interface Watcher { socket: WebSocket; changed: Set<number> }

/**
 * Keeps every open map up to date. Changes are gathered and sent twice a second, so a hundred vehicles that each report
 * every second don't mean a hundred messages. A map on a slow line isn't sent a growing queue: while its line is full its
 * changes keep gathering, and it then gets each vehicle's newest position once.
 */
export class LiveMaps {
  private readonly fleet: Fleet;
  private readonly allowed: (token: string) => boolean;
  private readonly watchers = new Set<Watcher>();
  private readonly timers: NodeJS.Timeout[];

  constructor(fleet: Fleet, allowed: (token: string) => boolean, every = 500) {
    this.fleet = fleet;
    this.allowed = allowed;
    fleet.on('vehicle', id => { for (const w of this.watchers) w.changed.add(id); });
    fleet.on('event', event => this.toAll({ type: 'event', event }));
    fleet.on('zones', () => this.toAll({ type: 'zones', zones: fleet.zones() }));
    fleet.on('removed', id => { for (const w of this.watchers) w.changed.delete(id); this.toAll({ type: 'removed', id }); });
    this.timers = [setInterval(() => this.flush(), every), setInterval(() => { for (const w of this.watchers) w.socket.ping(); }, 30_000)];
  }

  get count(): number {
    return this.watchers.size;
  }

  add(socket: WebSocket): void {
    // A browser can't add a header to a WebSocket, and a token in the address would end up in logs. So it comes first thing.
    const late = setTimeout(() => socket.close(4401), 5000);
    socket.once('close', () => clearTimeout(late));
    socket.once('message', text => {
      clearTimeout(late);
      let token: unknown;
      try { token = (JSON.parse(text) as { token?: unknown } | null)?.token; } catch { /* not a string then */ }
      if (typeof token !== 'string' || !this.allowed(token)) return socket.close(4401);
      const watcher = { socket, changed: new Set<number>() };
      socket.send(JSON.stringify({ type: 'hello', vehicles: this.fleet.all(), zones: this.fleet.zones(), events: this.fleet.events(50) }));
      this.watchers.add(watcher);
      socket.once('close', () => this.watchers.delete(watcher));
    });
  }

  private toAll(message: object): void {
    const text = JSON.stringify(message);
    for (const w of this.watchers) {
      // This one hasn't kept up for a long time. It will come back by itself and get everything afresh.
      if (w.socket.waiting > 4_000_000) w.socket.close(1013);
      else w.socket.send(text);
    }
  }

  flush(): void {
    const made = new Map<number, unknown>(); // work each vehicle out once, however many are watching
    for (const w of this.watchers) {
      if (!w.changed.size || w.socket.waiting > 65_536) continue;
      const vehicles = [...w.changed].map(id => made.get(id) ?? (made.set(id, this.fleet.get(id)), made.get(id)));
      w.changed.clear();
      w.socket.send(JSON.stringify({ type: 'vehicles', vehicles }));
    }
  }

  stop(): void {
    this.timers.forEach(clearInterval);
    for (const w of this.watchers) w.socket.close(1001);
  }
}
