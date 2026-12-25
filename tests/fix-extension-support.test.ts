import { afterEach, expect, it, vi } from 'vitest';
import type { Command, Result, StreamBatch } from '../src/protocol.js';

// Extension modules use a separate tsconfig with Chrome globals.
const { __test__, executeWithJournal } = await vi.importActual<{
  __test__: { reset(): void };
  executeWithJournal(cmd: Command, execute: (cmd: Command) => Promise<Result>): Promise<Result>;
}>('../extension/src/journal.js');
const { NativeHost } = await vi.importActual<{
  NativeHost: new (execute: (cmd: Command) => Promise<Result>) => { connect(): boolean };
}>('../extension/src/native.js');

afterEach(() => {
  __test__.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function journalStorage() {
  let saved = {};
  const set = vi.fn(async (value: object) => { saved = structuredClone(value); });
  vi.stubGlobal('chrome', { storage: { session: { get: async () => structuredClone(saved), set } } });
  return set;
}

it('persists concurrent cold-start commands together before execution and replays both after restart', async () => {
  const set = journalStorage();
  const execute = vi.fn(async ({ id }: { id: string }) => ({ id, ok: true }));
  const run = () => Promise.all(['a', 'b'].map(id => executeWithJournal({ id, action: 'exec' }, execute)));
  await run();
  __test__.reset();
  await run();
  expect.soft(execute).toHaveBeenCalledTimes(2);
  expect(set).toHaveBeenCalledTimes(2);
  expect(set.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0]);
});

it('applies the 64 KiB journal limit to UTF-8 results', async () => {
  journalStorage();
  const cmd = { id: 'a', action: 'exec' } as const;
  const execute = async () => ({ id: cmd.id, ok: true, data: '界'.repeat(25000) });
  await executeWithJournal(cmd, execute);
  __test__.reset();
  expect((await executeWithJournal(cmd, execute)).errorCode).toBe('result_evicted');
});

function nativeMock() {
  vi.useFakeTimers();
  const connectNative = vi.fn(() => ({
    onMessage: { addListener: vi.fn() }, onDisconnect: { addListener: vi.fn() },
    disconnect: vi.fn(), postMessage: vi.fn(),
  }));
  const get = vi.fn(async () => ({ browsermcpBrowserId: 'profile' }));
  vi.stubGlobal('chrome', {
    alarms: { onAlarm: { addListener: vi.fn() }, create: vi.fn() },
    runtime: { connectNative, getManifest: () => ({ version: '1' }) },
    storage: { local: { get } },
  });
  return { host: new NativeHost(vi.fn()), connectNative, get };
}

it('reconnects after a local disconnect during hello', async () => {
  const { host, connectNative, get } = nativeMock();
  get.mockRejectedValueOnce(new Error('storage unavailable'));
  host.connect();
  await vi.advanceTimersByTimeAsync(3000);
  expect(connectNative).toHaveBeenCalledTimes(2);
  expect(connectNative.mock.results[1].value.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'hello' }));
});

it('backs off when connectNative throws synchronously', async () => {
  const { host, connectNative } = nativeMock();
  connectNative.mockImplementation(() => { throw new Error('unavailable'); });
  host.connect();
  await vi.advanceTimersByTimeAsync(7000);
  expect(connectNative).toHaveBeenCalledTimes(4);
});

vi.mock('../extension/src/cdp.js', () => ({
  subscribeConsole: (_tab: number, push: (entry: object) => void) => {
    push({ message: 'during attach' });
    return () => {};
  },
  ensureAttached: vi.fn(),
}));

it('includes events received during watch setup in the first poll', async () => {
  const streams = await vi.importActual<{
    watchStream(session: string, source: string, event: undefined, options: object, tab: number): Promise<{ id: string; cursor: string }>;
    readStream(session: string, id: string, options: { cursor: string }): StreamBatch;
    closeStream(session: string, id: string): void;
  }>('../extension/src/streams.js');
  const { id, cursor } = await streams.watchStream('s', 'console', undefined, {}, 1);
  const batch = streams.readStream('s', id, { cursor });
  streams.closeStream('s', id);
  expect(batch.entries[0]?.message).toBe('during attach');
});
