import { once } from 'node:events';
import { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { ExtensionBridge } from '../src/host/bridge.js';
import { encodeFrame, FrameDecoder, NativeChannel } from '../src/host/native-messaging.js';
import { readControl } from '../src/host/socket.js';

function concatBytes(feed: () => void): number {
  const spy = vi.spyOn(Buffer, 'concat');
  try {
    feed();
    return spy.mock.results.reduce((sum, result) => sum + result.value.length, 0);
  } finally { spy.mockRestore(); }
}

it('assembles fragmented native frames with linear copying', () => {
  const decoder = new FrameDecoder();
  const value = '🌊'.repeat(65536);
  const wire = Buffer.concat([encodeFrame(value), encodeFrame(42)]);
  const messages: unknown[] = [];
  const copied = concatBytes(() => {
    messages.push(...decoder.push(wire.subarray(0, 1)));
    for (let i = 1; i < wire.length; i += 1024) messages.push(...decoder.push(wire.subarray(i, i + 1024)));
  });
  expect(messages).toEqual([value, 42]);
  expect(copied).toBeLessThanOrEqual(wire.length);
});

it('assembles fragmented IPC control lines with linear copying and preserves trailing bytes', async () => {
  const socket = new Socket();
  try {
    const response = readControl(socket);
    const value = '🌊'.repeat(8192);
    const wire = Buffer.from(JSON.stringify(value) + '\nnext');
    const copied = concatBytes(() => {
      for (let i = 0; i < wire.length; i += 128) socket.emit('data', wire.subarray(i, i + 128));
    });
    expect(await response).toBe(value);
    expect(socket.read()?.toString()).toBe('next');
    expect(copied).toBeLessThanOrEqual(wire.length);
  } finally { socket.destroy(); }
});

it('rejects pending commands when only the native output closes', async () => {
  const output = new PassThrough();
  const channel = new NativeChannel(new PassThrough(), output);
  const bridge = new ExtensionBridge(channel);
  const result = bridge.send('ping').catch(error => error);
  output.destroy();
  await once(output, 'close');
  try { expect(channel.isClosed).toBe(true); } finally { channel.close(); }
  expect(await result).toMatchObject({ code: 'extension_disconnected' });
});
