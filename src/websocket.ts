import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

/**
 * The server's side of a WebSocket (RFC 6455), text messages only. Browsers bring the other side.
 *
 * A message comes as one or more frames. Each has two bytes with flags and a length, perhaps a longer length, four
 * bytes of mask, and the data, which has been XORed with the mask.
 */
export class WebSocket extends EventEmitter<{ message: [string]; close: [number] }> {
  private readonly stream: Duplex;
  private readonly limit: number;
  private buffer: Buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private size = 0;
  private continuing = false;
  private done = false;
  private answered = true;

  constructor(stream: Duplex, limit = 65_536) {
    super();
    this.stream = stream;
    this.limit = limit;
    stream.on('data', (data: Buffer) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, data]) : data;
      try {
        while (!this.done && this.frame()) { /* one frame at a time */ }
      } catch (e) {
        if (!(e instanceof Broken)) throw e;
        this.close(e.code);
      }
    });
    stream.on('error', () => this.finish(1006));
    stream.on('close', () => this.finish(1006));
    stream.on('end', () => { this.finish(1006); stream.end(); });
  }

  /** Answers a browser's request to change over to a WebSocket. Undefined if it wasn't a proper one. */
  static accept(req: IncomingMessage, stream: Duplex, head: Buffer): WebSocket | undefined {
    const key = req.headers['sec-websocket-key'];
    if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket' || req.headers['sec-websocket-version'] !== '13' || !key || Buffer.from(key, 'base64').length !== 16) {
      stream.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nSec-WebSocket-Version: 13\r\n\r\n');
      return undefined;
    }
    const proof = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    stream.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${proof}\r\n\r\n`);
    if (head.length) stream.unshift(head);
    return new WebSocket(stream);
  }

  /** Reads one frame if all of it has arrived. */
  private frame(): boolean {
    const b = this.buffer;
    if (b.length < 2) return false;
    const last = (b[0]! & 0x80) !== 0, kind = b[0]! & 15, control = kind >= 8;
    let length = b[1]! & 127, at = 2;
    if (b[0]! & 0x70) throw new Broken(1002); // an extension we never agreed to
    if (!(b[1]! & 0x80)) throw new Broken(1002); // browsers always mask
    if (control && (!last || length > 125)) throw new Broken(1002);
    if (length === 126) {
      if (b.length < 4) return false;
      length = b.readUInt16BE(2);
      at = 4;
    } else if (length === 127) {
      if (b.length < 10) return false;
      const long = b.readBigUInt64BE(2);
      if (long > BigInt(this.limit)) throw new Broken(1009);
      length = Number(long);
      at = 10;
    }
    if (!control && this.size + length > this.limit) throw new Broken(1009); // before waiting for it all
    if (b.length < at + 4 + length) return false;
    const mask = b.subarray(at, at + 4);
    const data = Buffer.from(b.subarray(at + 4, at + 4 + length));
    for (let i = 0; i < data.length; i++) data[i]! ^= mask[i & 3]!;
    this.buffer = b.subarray(at + 4 + length);

    if (kind === 8) {
      if (data.length === 1) throw new Broken(1002);
      this.close(data.length ? data.readUInt16BE(0) : 1000);
    } else if (kind === 9) {
      this.write(10, data);
    } else if (kind === 10) {
      this.answered = true;
    } else if (kind > 2) {
      throw new Broken(1002);
    } else {
      if (kind === 2) throw new Broken(1003);
      if (this.continuing !== (kind === 0)) throw new Broken(1002);
      this.parts.push(data);
      this.size += length;
      this.continuing = !last;
      if (last) {
        const whole = Buffer.concat(this.parts);
        this.parts = [];
        this.size = 0;
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(whole);
        } catch {
          throw new Broken(1007);
        }
        this.emit('message', text);
      }
    }
    return true;
  }

  private write(kind: number, data: Buffer): void {
    if (this.done || this.stream.destroyed) return;
    const head = data.length < 126 ? Buffer.from([0x80 | kind, data.length]) : data.length < 65_536 ? Buffer.alloc(4) : Buffer.alloc(10);
    if (head.length > 2) {
      head[0] = 0x80 | kind;
      head[1] = head.length === 4 ? 126 : 127;
      if (head.length === 4) head.writeUInt16BE(data.length, 2);
      else head.writeBigUInt64BE(BigInt(data.length), 2);
    }
    this.stream.write(Buffer.concat([head, data]));
  }

  send(text: string): void {
    this.write(1, Buffer.from(text));
  }

  /** What has been sent but not yet taken by the network. It grows when the other side is slow. */
  get waiting(): number {
    return this.stream.writableLength;
  }

  /** Asks whether the other side is still there. If the last question had no answer, hangs up. */
  ping(): void {
    if (!this.answered) return void this.stream.destroy();
    this.answered = false;
    this.write(9, Buffer.alloc(0));
  }

  close(code = 1000): void {
    if (this.done) return;
    const valid = (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code < 5000);
    const data = Buffer.alloc(2);
    data.writeUInt16BE(valid ? code : 1002);
    this.write(8, data);
    this.finish(code);
    this.stream.end();
    setTimeout(() => this.stream.destroy(), 2000).unref();
  }

  private finish(code: number): void {
    if (this.done) return;
    this.done = true;
    this.emit('close', code);
  }
}

/** The other side broke the rules, or a limit. */
class Broken extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`closing with ${code}`);
    this.code = code;
  }
}
