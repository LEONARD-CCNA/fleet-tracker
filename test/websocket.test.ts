import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { test } from 'node:test';
import { at, program, TOKEN } from './setup.ts';

/** A browser's side, byte by byte, so that it can also get things wrong. */
async function dial(port: number): Promise<{ socket: Socket; next: () => Promise<{ kind: number; data: Buffer }>; send: (kind: number, data: Buffer | string, last?: boolean) => void }> {
  const socket = connect(port, '127.0.0.1');
  let buffer = Buffer.alloc(0);
  let wake = () => {};
  socket.on('data', d => { buffer = Buffer.concat([buffer, d]); wake(); }).on('error', () => {}).on('close', () => wake());
  const until = async (ready: () => boolean) => { while (!ready()) { if (socket.destroyed) throw new Error('hung up'); await new Promise<void>(r => { wake = r; }); } };
  socket.write('GET /live HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
  await until(() => buffer.includes('\r\n\r\n'));
  assert.match(buffer.toString(), /101 Switching[^]*Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/); // the example in the RFC
  buffer = buffer.subarray(buffer.indexOf('\r\n\r\n') + 4);
  return {
    socket,
    async next() {
      const head = () => buffer.length < 2 ? 99 : buffer[1]! < 126 ? 2 : buffer[1] === 126 ? 4 : 10;
      const size = () => head() === 2 ? buffer[1]! : head() === 4 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
      await until(() => buffer.length >= head() && buffer.length >= head() + size());
      const frame = { kind: buffer[0]! & 15, data: Buffer.from(buffer.subarray(head(), head() + size())) };
      buffer = buffer.subarray(head() + size());
      return frame;
    },
    send(kind, data, last = true) { socket.write(masked(kind, Buffer.from(data), last)); },
  };
}

function masked(kind: number, data: Buffer, last = true): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  const head = data.length < 126 ? Buffer.from([(last ? 128 : 0) | kind, 128 | data.length]) : Buffer.from([(last ? 128 : 0) | kind, 128 | 126, data.length >> 8, data.length & 255]);
  return Buffer.concat([head, mask, data.map((b, i) => b ^ mask[i & 3]!)]);
}

const hello = JSON.stringify({ token: TOKEN });

test('a message can come in pieces of any size, with a ping in between', async t => {
  const p = await program(t);
  const a = await dial(p.port);
  a.send(1, hello.slice(0, 5), false);
  a.send(9, 'are you there');
  a.send(0, hello.slice(5, 9), false);
  a.send(0, hello.slice(9));
  assert.deepEqual(await a.next(), { kind: 10, data: Buffer.from('are you there') });
  assert.equal(JSON.parse((await a.next()).data.toString()).type, 'hello');

  const b = await dial(p.port);
  for (const byte of masked(1, Buffer.from(hello))) { b.socket.write(Buffer.from([byte])); await new Promise(setImmediate); }
  assert.equal(JSON.parse((await b.next()).data.toString()).type, 'hello');
  b.send(8, Buffer.from([3, 232]));
  assert.deepEqual(await b.next(), { kind: 8, data: Buffer.from([3, 232]) });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(p.live.count, 1);
});

test('broken frames close the line with the right code', async t => {
  const p = await program(t);
  const cases: [string, Buffer, number][] = [
    ['not masked', Buffer.from([0x81, 2, 65, 65]), 1002],
    ['an extension', Buffer.concat([Buffer.from([0xc1]), masked(1, Buffer.from('x')).subarray(1)]), 1002],
    ['unknown kind', masked(3, Buffer.from('x')), 1002],
    ['continuing nothing', masked(0, Buffer.from('x')), 1002],
    ['a ping in pieces', masked(9, Buffer.from('x'), false), 1002],
    ['binary', masked(2, Buffer.from('x')), 1003],
    ['not UTF-8', masked(1, Buffer.from([0xff, 0xfe])), 1007],
    ['too big, said before it is sent', Buffer.from([0x81, 0xff, 0, 0, 0, 1, 0, 0, 0, 0]), 1009],
    ['a close code that means nothing', masked(8, Buffer.from([3, 237])), 1002],
  ];
  for (const [why, bytes, code] of cases) {
    const c = await dial(p.port);
    c.socket.write(bytes);
    const answer = await c.next();
    assert.deepEqual([answer.kind, answer.data.readUInt16BE(0)], [8, code], why);
  }
  const wrong = connect(p.port, '127.0.0.1');
  wrong.write('GET /live HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  assert.match(String(await new Promise(r => wrong.once('data', r))), /^HTTP\/1.1 400/);
});

test('the map needs the token', async t => {
  const p = await program(t);
  for (const text of ['{"token":"wrong"}', 'nonsense', 'null', '{"token":5}']) {
    const ws = new WebSocket(`ws://127.0.0.1:${p.port}/live`);
    ws.onopen = () => ws.send(text);
    assert.equal(await new Promise(r => { ws.onclose = e => r(e.code); }), 4401, text);
  }
  assert.equal(p.live.count, 0);
});

test('maps get what changed, gathered together', async t => {
  const p = await program(t);
  const { body: { vehicle, key } } = await p.call('POST', '/api/vehicles', { name: 'Van', plate: 'KDA 1A', speedLimit: 50 });
  const ws = new WebSocket(`ws://127.0.0.1:${p.port}/live`);
  const messages: any[] = [];
  let wake = () => {};
  ws.onmessage = e => { messages.push(JSON.parse(e.data as string)); wake(); };
  const take = async () => { while (!messages.length) await new Promise<void>(r => { wake = r; }); return messages.shift(); };
  await new Promise(r => { ws.onopen = r; });
  ws.send(hello);
  assert.equal((await take()).vehicles[0].status, 'new');
  for (let i = 0; i < 20; i++) {
    p.clock.now += 5000;
    assert.equal((await p.call('POST', '/api/report', { ...at(i * 100), speed: 72 }, key)).status, 200);
  }
  const event = messages.find(m => m.type === 'event') ?? await take();
  assert.equal(event.event.kind, 'speeding');
  messages.length = 0;
  p.live.flush();
  p.live.flush();
  await p.call('POST', '/api/zones', { name: 'Depot', shape: { kind: 'circle', ...at(0), radius: 50 } });
  await p.call('DELETE', `/api/vehicles/${vehicle.id}`);
  const rest = [];
  do rest.push(await take()); while (rest.at(-1).type !== 'removed');
  assert.deepEqual(rest.filter(m => m.type !== 'vehicles').map(m => m.type), ['zones', 'removed']);
  assert.ok(rest.filter(m => m.type === 'vehicles').length <= 2, 'twenty reports are not twenty messages');
  ws.close();
});

test('a map that does not read gets the newest state, not a queue', async t => {
  const p = await program(t);
  const { body: { key } } = await p.call('POST', '/api/vehicles', { name: 'x'.repeat(60), plate: 'KDA 1A' });
  const c = await dial(p.port);
  c.send(1, hello);
  await c.next();
  c.socket.pause();
  const [watcher] = [...p.live['watchers']];
  const zone = (i: number) => p.fleet.addZone(`zone ${i}`, { kind: 'polygon', points: Array.from({ length: 200 }, (_, k) => at(i, k)) });
  let zones = 0;
  while (watcher!.socket.waiting <= 65_536) zone(zones++); // fill the line
  const full = watcher!.socket.waiting;
  for (let i = 0; i < 50; i++) {
    p.clock.now += 1000;
    await p.call('POST', '/api/report', { ...at(-5000 - i), speed: 1 }, key);
    p.live.flush();
  }
  assert.ok(watcher!.socket.waiting <= full, 'nothing was added while it was full');
  assert.deepEqual([...watcher!.changed], [1], 'one vehicle to send later, once');
  while (p.live.count && zones < 200) zone(zones++);
  assert.equal(p.live.count, 0, 'in the end it is let go');
});
