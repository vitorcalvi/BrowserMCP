import { expect, it, vi } from 'vitest';
import { REDACTED } from '../src/shared/redact.js';
import { fakeBrowser } from './helpers/fake-browser.js';

it('redacts run errors in both content and metadata', async ({ onTestFinished }) => {
  const b = await fakeBrowser();
  onTestFinished(b.close);
  const secret = 'private-value-123';
  b.rt.session('fake-session').secrets.add(secret);
  const result = await b.run(`throw new Error("${secret}")`);
  expect(result.text).toContain(REDACTED);
  expect(result.meta?.error?.message).toContain(REDACTED);
  expect(JSON.stringify(result.meta)).not.toContain(secret);
});

it('forgets the current page only after a successful list excludes it', async ({ onTestFinished }) => {
  const b = await fakeBrowser();
  onTestFinished(b.close);
  const state = b.rt.session('fake-session');
  state.current = 'page-one';
  const tabs = vi.spyOn(b.page, 'tabs').mockRejectedValueOnce(new Error('temporarily unavailable'));
  expect((await b.run('1')).isError).toBe(false);
  expect(state.current).toBe('page-one');
  tabs.mockResolvedValueOnce([]);
  expect((await b.run('2')).isError).toBe(false);
  expect(state.current).toBeUndefined();
});

it('serves the guide and status without scanning session pages', async ({ onTestFinished }) => {
  const b = await fakeBrowser();
  onTestFinished(b.close);
  const scan = vi.spyOn(b.rt, 'sessionSecrets');
  for (const args of [{}, { topic: 'status' }]) {
    const result = await b.client.callTool({ name: 'browser_docs', arguments: args });
    expect(result.isError).toBeFalsy();
  }
  expect(scan).not.toHaveBeenCalled();
});
