/**
 * Native Messaging framing over stdio: 4-byte little-endian length prefix + UTF-8 JSON.
 * Chrome spawns the host and owns stdin/stdout; everything we log goes to stderr.
 */
import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { MAX_FRAME_BYTES } from '../protocol.js';

export function encodeFrame(message: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(message), 'utf8');
  if (json.length > MAX_FRAME_BYTES) {
    throw new Error(`native messaging frame too large: ${json.length} bytes (max ${MAX_FRAME_BYTES})`);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

/** Incremental decoder: feed chunks, get complete messages. */
export class FrameDecoder {
  private readonly header = Buffer.alloc(4);
  private headerBytes = 0;
  private readonly parts: Buffer[] = [];
  private remaining = 0;
  onBadFrame: ((err: Error, preview: string) => void) | null = null;
  push(chunk: Buffer): unknown[] {
    const out: unknown[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (this.headerBytes < 4) {
        const copied = chunk.copy(this.header, this.headerBytes, offset);
        offset += copied;
        this.headerBytes += copied;
        if (this.headerBytes < 4) break;
        this.remaining = this.header.readUInt32LE(0);
      }
      const size = Math.min(this.remaining, chunk.length - offset);
      const part = chunk.subarray(offset, offset + size);
      offset += size;
      this.remaining -= size;
      this.parts.push(part);
      if (this.remaining > 0) break;
      const body = (this.parts.length === 1 ? part : Buffer.concat(this.parts)).toString('utf8');
      this.parts.length = 0;
      this.headerBytes = 0;
      try { out.push(JSON.parse(body)); } catch (err) { this.onBadFrame?.(err as Error, body.slice(0, 200)); }
    }
    return out;
  }
}

export interface NativeChannelEvents {
  message: [unknown];
  close: [];
  error: [Error];
}

/** Bidirectional Native Messaging channel on a pair of streams (stdin/stdout by default). */
export class NativeChannel extends EventEmitter<NativeChannelEvents> {
  private readonly decoder = new FrameDecoder();
  private closed = false;
  constructor(input: Readable, private readonly output: Writable) {
    super();
    this.decoder.onBadFrame = (err, preview) => this.emit('error', new Error(`bad native frame: ${err.message} (${preview})`));
    input.on('data', (chunk: Buffer) => {
      let messages: unknown[];
      try { messages = this.decoder.push(chunk); } catch (err) { this.emit('error', err as Error); return; }
      for (const m of messages) this.emit('message', m);
    });
    input.on('end', () => this.close());
    input.on('close', () => this.close());
    const failed = (err: Error) => { this.close(); this.emit('error', err); };
    input.on('error', failed);
    output.on('error', failed);
    output.on('close', () => this.close());
  }
  send(message: unknown): void {
    if (this.closed) throw new Error('native channel closed');
    this.output.write(encodeFrame(message));
  }
  get isClosed(): boolean { return this.closed; }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}
