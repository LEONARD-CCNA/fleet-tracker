/** Runs the real program with simulated vehicles, watches it like a map does, and restarts it. */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const env = { ...process.env, PORT: '8299', FLEET_URL: 'http://localhost:8299', FLEET_TOKEN: 'smoke-test-token', DATABASE: join(mkdtempSync(join(tmpdir(), 'fleet-')), 'fleet.db') };
const get = async (path: string): Promise<any> => (await fetch(env.FLEET_URL + path, { headers: { Authorization: `Bearer ${env.FLEET_TOKEN}` } })).json();
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const ended = (p: ChildProcess) => new Promise<number | null>(r => p.once('exit', r));
const check = (ok: boolean, what: string) => { console.log(`${ok ? 'ok' : 'FAILED'}: ${what}`); if (!ok) { program.kill(); process.exit(1); } };

async function start(): Promise<ChildProcess> {
  const p = spawn('node', ['--disable-warning=ExperimentalWarning', 'src/main.ts'], { env, stdio: 'inherit' });
  for (let i = 0; i < 100; i++) { await pause(100); if (await fetch(`${env.FLEET_URL}/health`).then(r => r.ok, () => false)) return p; }
  throw new Error('it did not start');
}

let program = await start();
const begin = performance.now();
const cars = spawn('node', ['src/simulate.ts', '60', '10'], { env, stdio: 'inherit' });
await pause(3000);
const messages: any[] = [];
const ws = new WebSocket('ws://localhost:8299/live');
ws.onopen = () => ws.send(JSON.stringify({ token: env.FLEET_TOKEN }));
ws.onmessage = e => messages.push(JSON.parse(String(e.data)));
check(await ended(cars) === 0, `the simulator ran, history and all, in ${Math.round((performance.now() - begin) / 1000)} s`);
await pause(700);
check(messages[0]?.type === 'hello' && messages[0].vehicles.length === 6, 'the map got all six vehicles');
const moves = messages.filter(m => m.type === 'vehicles').length;
check(moves >= 2 && moves <= 20, `then ${moves} updates`);
const events = await get('/api/events?limit=500');
const count = (kind: string) => events.filter((e: any) => e.kind === kind).length;
check(count('entered') > 3 && count('left') > 3 && count('speeding') > 3, `an hour of driving: ${count('entered')} times into a zone, ${count('left')} out, ${count('speeding')} times speeding`);
const van = messages[0].vehicles.find((v: any) => v.name === 'Van 1');
const { recorded, points } = await get(`/api/vehicles/${van.id}/track`);
check(recorded > 1700 && points.length < recorded / 5, `its track has ${recorded} points and is drawn with ${points.length}`);
const before = await get(`/api/vehicles/${van.id}`);
const closed = new Promise<number>(r => { ws.onclose = e => r(e.code); });
program.kill();
check(await closed === 1001, 'the map was told that the program is stopping');
check(await ended(program) === 0, 'it stopped cleanly');
program = await start();
check(JSON.stringify(await get(`/api/vehicles/${van.id}`)) === JSON.stringify(before), 'after a restart everything is as it was');
program.kill();
