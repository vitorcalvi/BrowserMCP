import { expect, it, vi } from 'vitest';
import { JsSession } from '../src/mcp/js-session.js';

it.each(['js_reset', 'js_closed', 'js_cancelled'])('skips execution on %s during prelude', async code => {
  const controller = new AbortController();
  const session = new JsSession({}, undefined, undefined, async () => {
    if (code === 'js_reset') session.reset();
    else if (code === 'js_closed') await session.dispose();
    else controller.abort();
  });
  try {
    const result = await session.run('1', { signal: controller.signal });
    expect(result).toMatchObject({ value: undefined, writes: [], images: [], error: { code } });
  } finally {
    await session.dispose();
  }
});

it.each([false, true])('respects pending cleanup after drain timeout (readOnly=%s)', async readOnly => {
  vi.useFakeTimers();
  let release!: () => void;
  const session = new JsSession({}, () => new Promise<void>(resolve => { release = resolve; }));
  try {
    session.reset();
    const fn = vi.fn(async (running?: { seconds: number }) => running);
    const turn = session.turn(fn, { waitMs: 20_000, readOnly });
    const outcome = turn.catch(error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject(readOnly ? { seconds: 0 } : { code: 'js_busy' });
    expect(fn).toHaveBeenCalledTimes(readOnly ? 1 : 0);
  } finally {
    release();
    vi.useRealTimers();
  }
});
