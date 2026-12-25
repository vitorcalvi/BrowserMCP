import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const cdp = vi.hoisted(() => ({
  ensureAttached: async () => {},
  hasFrameTarget: vi.fn(async () => false),
  sendDebuggerCommand: vi.fn(),
  sendCommandInFrameTarget: vi.fn(),
  evaluationValue: (result: { value: unknown }) => result.value,
}));
vi.mock('../extension/src/cdp.js', () => cdp);

let world: {
  registerFrameTracking(): void;
  evaluateMain(tab: number, frame: string, expression: string, aggressive: boolean): Promise<unknown>;
  engineContextId(tab: number, frame: string | null, aggressive: boolean): Promise<number>;
};

beforeEach(async () => {
  vi.resetModules();
  world = await vi.importActual('../extension/src/world.js');
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function trackFrame() {
  const onEvent = { addListener: vi.fn() };
  const noop = { addListener() {} };
  vi.stubGlobal('chrome', { debugger: { onEvent, onDetach: noop }, tabs: { onRemoved: noop } });
  world.registerFrameTracking();
  return () => onEvent.addListener.mock.calls[0][0]({ tabId: 1 }, 'Runtime.executionContextCreated', {
    context: { id: 7, auxData: { frameId: 'child', isDefault: true } },
  });
}

it('uses the known root context without attempting a debugger attach for each read', async () => {
  const created = trackFrame();
  created();
  cdp.sendDebuggerCommand.mockResolvedValue({ result: { value: 'child' } });
  expect(await world.evaluateMain(1, 'child', 'name', false)).toBe('child');
  expect(cdp.hasFrameTarget).not.toHaveBeenCalled();
});

it('keeps a root context on its session if a frame target appears mid-read', async () => {
  vi.useFakeTimers();
  const created = trackFrame();
  cdp.hasFrameTarget.mockResolvedValueOnce(false).mockResolvedValue(true);
  cdp.sendDebuggerCommand.mockImplementation(async (_, method) => {
    if (method === 'Runtime.enable') created();
    else return { result: { value: 'child' } };
  });
  cdp.sendCommandInFrameTarget.mockResolvedValue({ result: { value: 'wrong context' } });
  const start = Date.now();
  const read = world.evaluateMain(1, 'child', 'name', false);
  const elapsed = read.then(() => Date.now() - start);
  await vi.advanceTimersByTimeAsync(100);
  expect.soft(await elapsed).toBe(0);
  expect(await read).toBe('child');
  expect(cdp.sendDebuggerCommand).toHaveBeenCalledWith({ tabId: 1 }, 'Runtime.evaluate', expect.objectContaining({ contextId: 7 }), undefined);
});

it('can fetch the page module again after a transient failure', async () => {
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => path } });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(new Response('')));
  cdp.sendDebuggerCommand.mockResolvedValue({ executionContextId: 9 });
  await expect(world.engineContextId(1, 'child', false)).rejects.toThrow('offline');
  await expect(world.engineContextId(1, 'other', false)).resolves.toBe(9);
});

it.each([null, 'child'])('retries a failed engine install for frame %s', async frame => {
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => path } });
  vi.stubGlobal('fetch', async () => new Response(''));
  const install = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue({});
  cdp.sendDebuggerCommand.mockImplementation(async (_, method) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 };
    return install();
  });
  await expect(world.engineContextId(1, frame, false)).rejects.toThrow('timeout');
  expect(await world.engineContextId(1, frame, false)).toBe(9);
  expect(install).toHaveBeenCalledTimes(2);
});
