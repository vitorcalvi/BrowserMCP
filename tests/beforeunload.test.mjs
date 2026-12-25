import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../extension/src/sessions.js';
import { disarmBeforeUnload } from '../extension/src/beforeunload.js';
import { expectUnload, getDialog, registerListeners } from '../extension/src/cdp.js';

let dispatch;
vi.mock('../extension/src/native.js', () => ({
  NativeHost: class {
    constructor(handler) { dispatch = handler; }
    connect() {}
    event() {}
  },
}));
vi.mock('../extension/src/logs.js', () => ({ captureExtensionLogs() {}, extensionLogs: { push() {} } }));

function event() {
  const listeners = new Set();
  return {
    addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    fire: (...args) => { for (const fn of listeners) fn(...args); },
  };
}

let nextId = 0;
async function setup({ armed = true, frozen = false } = {}) {
  vi.useFakeTimers();
  const id = ++nextId;
  const tab = { id, url: 'https://example.com/', windowId: 1, status: 'complete' };
  const state = { attached: false, open: true };
  const tabs = {
    onRemoved: event(), onActivated: event(), onUpdated: event(),
    get: async () => { if (!state.open) throw new Error('No tab with id: ' + id); return { ...tab }; },
    query: async () => state.open ? [{ ...tab }] : [],
    remove: vi.fn(async () => { state.open = false; tabs.onRemoved.fire(id); }),
    update: vi.fn(async () => {}), group: async () => 10,
  };
  const handlers = { bubble() {}, capture() {}, property() {}, click() {} };
  const listeners = (armed ? ['bubble', 'capture', 'click'] : ['click']).map(objectId => ({
    type: objectId === 'click' ? 'click' : 'beforeunload', useCapture: objectId === 'capture', handler: { objectId },
  }));
  const win = {
    onbeforeunload: armed ? handlers.property : undefined,
    EventTarget: { prototype: { removeEventListener(type, fn, capture) {
      const i = listeners.findIndex(l => l.type === type && handlers[l.handler.objectId] === fn && l.useCapture === capture);
      if (i >= 0) listeners.splice(i, 1);
    } } },
  };
  const sendCommand = vi.fn(async (_, method, params) => {
    switch (method) {
      case 'Page.getFrameTree': return { frameTree: { frame: { id: 'main' } } };
      case 'Runtime.evaluate': return frozen ? new Promise(() => {}) : { result: { objectId: 'window' } };
      case 'DOMDebugger.getEventListeners': {
        const snapshot = [...listeners];
        if (win.onbeforeunload) snapshot.push({ type: 'beforeunload', useCapture: false, handler: { objectId: 'property' } });
        return { listeners: snapshot };
      }
      case 'Runtime.callFunctionOn': {
        const fn = runInNewContext('(' + params.functionDeclaration + ')');
        fn.apply(win, params.arguments.map(arg => arg.objectId ? handlers[arg.objectId] : arg.value));
        return {};
      }
      default: return {};
    }
  });
  vi.stubGlobal('chrome', {
    tabs, downloads: { onCreated: event() },
    debugger: { onEvent: event(), onDetach: event(), sendCommand,
      attach: async () => { state.attached = true; }, detach: async () => { state.attached = false; } },
    storage: { session: { get: async () => ({}), set: async () => {} } },
    windows: { onFocusChanged: event(), onRemoved: event() },
    runtime: { onMessage: event(), onInstalled: event(), onStartup: event() },
    tabGroups: { onRemoved: event(), update: async () => {} },
    webNavigation: { onCreatedNavigationTarget: event(), onErrorOccurred: event(), onCommitted: event() },
  });
  registerListeners();
  const manager = new SessionManager(() => {});
  await manager.ready();
  const dialog = type => chrome.debugger.onEvent.fire({ tabId: id }, 'Page.javascriptDialogOpening', { type });
  return { id, tab, tabs, manager, session: manager.get('test'), state, sendCommand, dialog, win, listeners };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('beforeunload', () => {
  it('removes bubble, capture and property handlers and keeps unrelated listeners', async () => {
    const { id, win, listeners } = await setup();
    expect(await disarmBeforeUnload(id)).toBe(3);
    expect(win.onbeforeunload).toBeNull();
    expect(listeners.map(l => l.handler.objectId)).toEqual(['click']);
  });

  it('leaves a page without unload handlers untouched', async () => {
    const { id, win, sendCommand } = await setup({ armed: false });
    expect(await disarmBeforeUnload(id)).toBe(0);
    expect(win.onbeforeunload).toBeUndefined();
    expect(sendCommand.mock.calls.map(c => c[1])).toContain('DOMDebugger.getEventListeners');
    expect(sendCommand.mock.calls.map(c => c[1])).not.toContain('Runtime.callFunctionOn');
  });

  it('keeps the agent debugger through removal and accepts a late prompt', async () => {
    const { id, tab, tabs, manager, session, state, win, dialog, sendCommand } = await setup();
    await manager.adoptCreatedTab(session, tab);
    tabs.remove.mockImplementationOnce(async () => { dialog('beforeunload'); });
    const closing = manager.endTab(session, id, 'close');
    await vi.advanceTimersByTimeAsync(100);
    expect(state.attached).toBe(true);
    expect(win.onbeforeunload).toBeNull();
    expect(sendCommand).toHaveBeenCalledWith({ tabId: id }, 'Page.handleJavaScriptDialog', { accept: true });
    state.open = false;
    tabs.onRemoved.fire(id);
    expect(await closing).toMatchObject({ closed: true });
  });

  it('closes even when the renderer never answers', async () => {
    const { id, tab, manager, session, state, sendCommand } = await setup({ frozen: true });
    await manager.adoptCreatedTab(session, tab);
    const closing = manager.endTab(session, id, 'close');
    await vi.advanceTimersByTimeAsync(1600);
    expect(sendCommand.mock.calls.map(c => c[1])).toContain('Runtime.evaluate');
    expect(state.open).toBe(false);
    expect(await closing).toMatchObject({ closed: true });
  });

  it.each(['claimed', 'unclaimed'])('preserves a %s user tab prompt and reports failed removal', async kind => {
    const { id, tabs, manager, session, dialog, win, listeners, sendCommand } = await setup();
    tabs.remove.mockImplementation(async () => { dialog('beforeunload'); });
    const claimed = kind === 'claimed';
    if (claimed) await manager.claimUserTab(session, { tabId: id });
    const check = claimed
      ? expect(manager.endTab(session, id, 'close')).rejects.toMatchObject({ code: 'tab_close_failed' })
      : expect(manager.closeUserTabs([{ tabId: id }])).resolves.toMatchObject({ closed: [], failed: [{ tabId: id, code: 'close_failed' }] });
    await vi.advanceTimersByTimeAsync(2100);
    await check;
    expect(win.onbeforeunload).toBeTypeOf('function');
    expect(listeners.map(l => l.handler.objectId)).toEqual(['bubble', 'capture', 'click']);
    expect(getDialog(id)?.type).toBe('beforeunload');
    expect(sendCommand.mock.calls.map(c => c[1])).not.toContain('Page.handleJavaScriptDialog');
    if (claimed) expect(await manager.resolveTab(session, String(id))).toBe(id);
  });

  it('keeps a surviving agent lease and disarms its leftover after session end', async () => {
    const { id, tab, tabs, manager, session, win } = await setup();
    await manager.adoptCreatedTab(session, tab);
    tabs.remove.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('busy'));
    const check = expect(manager.endTab(session, id, 'close')).rejects.toMatchObject({ code: 'tab_close_failed' });
    await vi.advanceTimersByTimeAsync(2100);
    await check;
    expect(await manager.resolveTab(session, String(id))).toBe(id);
    await manager.finalize(session, [], true);
    win.onbeforeunload = () => true;
    expect(await manager.closeUserTabs([{ tabId: id }])).toMatchObject({ closed: [id] });
    expect(win.onbeforeunload).toBeNull();
  });

  it('auto-accepts only beforeunload during the expected interval', async () => {
    const { id, dialog, sendCommand } = await setup();
    const stop = expectUnload(id);
    dialog('beforeunload');
    expect(getDialog(id)).toBeNull();
    expect(sendCommand).toHaveBeenCalledWith({ tabId: id }, 'Page.handleJavaScriptDialog', { accept: true });
    for (const type of ['alert', 'confirm', 'beforeunload']) {
      chrome.debugger.onEvent.fire({ tabId: id }, 'Page.javascriptDialogClosed', {});
      if (type === 'beforeunload') stop();
      dialog(type);
      expect(getDialog(id)?.type).toBe(type);
    }
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });
});

it('finishes a redirect back to the same URL and steps one entry back and forward', async () => {
  const { id, tab, tabs, sendCommand } = await setup();
  await import('../extension/src/background.js');
  let seq = 0;
  const command = (action, fields) => dispatch({ id: String(++seq), action, session: 'nav', ...fields });
  const { page } = await command('claim', { claim: { tabId: id } });
  expect(page).toBe(String(id));
  const entries = [11, 23, 47, 59].map(id => ({ id, url: tab.url + id }));
  let currentIndex = 2;
  tab.url = entries[currentIndex].url;
  tabs.update.mockImplementation(async (_, { url }) => {
    expect(url).toBe('https://example.com/bounce');
    chrome.webNavigation.onCommitted.fire({ tabId: id, frameId: 0, url: tab.url });
    tabs.onUpdated.fire(id, { status: 'complete' }, tab);
  });
  sendCommand.mockImplementation(async (_, method, params) => {
    if (method === 'Page.getNavigationHistory') return { currentIndex, entries };
    if (method === 'Page.navigateToHistoryEntry') {
      currentIndex = entries.findIndex(entry => entry.id === params.entryId);
      tab.url = entries[currentIndex].url;
    }
    return { result: { value: tab.url } };
  });
  const goto = command('navigate', { page, url: 'https://example.com/bounce' });
  await vi.advanceTimersByTimeAsync(500);
  expect(await goto).toMatchObject({ ok: true, data: { url: entries[2].url, timedOut: false } });
  expect(tabs.update).toHaveBeenCalled();
  for (const [historyOp, index] of [['back', 1], ['forward', 2]]) {
    expect(await command('history', { page, historyOp })).toMatchObject({ ok: true, data: { url: entries[index].url, timedOut: false } });
  }
  expect(sendCommand.mock.calls.map(c => c[1])).not.toContain('DOMDebugger.getEventListeners');
});
