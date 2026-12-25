import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { Runtime } from '../src/runtime/runtime.js';
// @ts-expect-error -- plain ESM guest module
import { createPlaywright } from '../src/mcp/js-playwright.mjs';

it('shares pending page creation and retries failures', async () => {
  const createPage = vi.fn(async () => ({})).mockRejectedValueOnce(new Error('failed'));
  const runtime = new Runtime({ backend: { createPage, subscribe: () => () => {} } as any });
  const get = () => runtime.pageFor('s', 'p');
  await expect(get()).rejects.toThrow('failed');
  const [a, b] = await Promise.all([get(), get()]);
  expect(b).toBe(a);
  expect(createPage).toHaveBeenCalledTimes(2);
});

it('does not cache a forgotten page when creation finishes', async () => {
  const runtime = new Runtime({ backend: { createPage: async () => ({}), subscribe: () => () => {} } as any });
  const pending = runtime.pageFor('s', 'p');
  runtime.forgetPage('s', 'p');
  await pending;
  expect(runtime.session('s').pages.has('p')).toBe(false);
  expect(runtime.session('s').pages.get('p')).not.toBe(await pending);
});

it('removes only its own bridge listeners on shutdown', async () => {
  const bridge = new EventEmitter();
  const other = () => {};
  for (const name of ['event', 'hello', 'close']) bridge.on(name, other);
  const runtime = new Runtime({ bridge: bridge as any });
  await runtime.shutdown();
  for (const name of ['event', 'hello', 'close']) expect(bridge.listeners(name)).toEqual([other]);
});

function guest() {
  const host = vi.fn(async () => ({ page: { id: 'p2' } }));
  const pw = createPlaywright({ host });
  const current = { id: 'p1', url: 'https://example.com' };
  return { page: pw.enter({ current, pages: [current] }), host };
}

it.each(['page', 'frame'])('rejects unsupported shadow content on %s', async kind => {
  const { page, host } = guest();
  const target = kind === 'page' ? page : page.mainFrame();
  await expect(target.content({ includeShadow: true })).rejects.toThrow('includeShadow');
  expect(host).not.toHaveBeenCalled();
  await target.content({ includeShadow: false });
  expect(host).toHaveBeenCalledTimes(1);
});

it('clearly rejects locator.content', () => {
  expect(() => guest().page.locator('div').content({ includeShadow: true })).toThrow('content');
});

it('rejects foreground creation before opening a tab', async () => {
  const { page, host } = guest();
  await expect(page.context().newPage({ background: false })).rejects.toThrow('background');
  expect(host).not.toHaveBeenCalled();
  await page.context().newPage({ background: true });
  expect(host).toHaveBeenCalledTimes(1);
});

it.each(['back', 'forward'])('returns null only for missing %s history', async direction => {
  const { page, host } = guest();
  const go = () => direction === 'back' ? page.goBack() : page.goForward();
  host.mockRejectedValueOnce(new Error(`There is no page to go ${direction} to in this tab's history.`));
  await expect(go()).resolves.toBeNull();
  host.mockRejectedValueOnce(new Error('disconnected'));
  await expect(go()).rejects.toThrow('disconnected');
});
