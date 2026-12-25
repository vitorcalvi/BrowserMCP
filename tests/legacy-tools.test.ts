import { afterEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from './helpers/fake-browser.js';
import { textOf } from './helpers/results.js';

const open: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of open.splice(0)) await close(); });
async function browser(opts: Parameters<typeof fakeBrowser>[0] = {}) {
  const b = await fakeBrowser(opts); open.push(b.close);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await b.client.callTool({ name, arguments: args });
    const first = (r.content as Array<{ text?: string }>)[0]?.text ?? '';
    let body: any; try { body = JSON.parse(first); } catch { body = first; }
    return { r, body, isError: Boolean(r.isError) };
  };
  return { ...b, call, js: async (code: string, args = {}) => (await call('js', { code, ...args })) };
}

describe('0.0.x tools', () => {
  it('answer but are not listed', async () => {
    const b = await browser();
    expect((await b.client.listTools()).tools.map(t => t.name).sort()).toEqual(['browser_docs', 'browser_run_code', 'browser_snapshot', 'browser_tabs']);
    expect((await b.js('return 1 + 1')).body).toEqual({ ok: true, value: 2 });
  });

  it('js drives tabs through browser, agent and helper', async () => {
    const b = await browser();
    const r = await b.js(`
      globalThis.T = await browser.tabs.new('https://example.com/a');
      return { id: T.id, sum: await T.evaluate(x => x + 1, { arg: 41 }), same: (await agent.browsers.getDefault()) !== undefined }`);
    expect(r.body, textOf(r.r)).toMatchObject({ ok: true, value: { sum: 42, same: true } });
    expect(r.body.value.id).toBeTruthy();
    const next = await b.js('const o = await helper.open_tab({ url: "https://example.com/b" }); return { kept: T.id, opened: typeof o.tabId, list: (await browser.tabs.list()).length }');
    expect(next.body, textOf(next.r)).toMatchObject({ ok: true, value: { kept: r.body.value.id, opened: 'string', list: 1 } });
  });

  it('js keeps the old envelope for errors, no value, console and nodeRepl output', async () => {
    const b = await browser();
    const failed = await b.js('throw Object.assign(new Error("no"), { code: "custom", hint: "try" })');
    expect(failed.isError).toBe(true);
    expect(failed.body).toMatchObject({ ok: false, error: { code: 'custom', message: 'no', hint: 'try' } });
    expect((await b.js('undefined')).body).toEqual({ ok: true, value: null });
    const out = await b.js('console.log("one"); nodeRepl.write("two"); return 3');
    expect(out.body).toEqual({ ok: true, value: 3 });
    expect(textOf(out.r)).toContain('one');
    expect(textOf(out.r)).toContain('two');
  });

  it('js has its own scope: names of the new globals are free, and browser_run_code is untouched', async () => {
    const b = await browser();
    expect((await b.js('const page = 7; const context = 8; return page + context')).body).toEqual({ ok: true, value: 15 });
    expect(await b.value('typeof page.getByRole')).toBe('function');
    await b.js('globalThis.kept = 1');
    expect(await b.value('typeof kept')).toBe('undefined');
    await b.call('js_reset');
    expect((await b.js('return typeof kept')).body).toEqual({ ok: true, value: 'undefined' });
  });

  it('typed tab commands work, and wait for js as before', async () => {
    const b = await browser();
    const tab = (await b.call('open_tab', { url: 'https://example.com/' })).body;
    expect(tab.tabId).toBeTruthy();
    const seen = await b.call('tab_observe', { tabId: tab.tabId, options: { mode: 'state' } });
    expect(seen.isError, textOf(seen.r)).toBe(false);
    expect(seen.body.state).toContain('Continue');
    const ref = /ref=([^\]]+)\]/.exec(seen.body.state)![1];
    const acted = await b.call('tab_act', { tabId: tab.tabId, action: { action: 'click', target: { ref } } });
    expect(acted.isError, textOf(acted.r)).toBe(false);
    expect(b.calls.act.map(a => a.kind)).toEqual(['click']);
    const slow = b.js('await new Promise(r => setTimeout(r, 300))');
    await new Promise(r => setTimeout(r, 100));
    expect((await b.call('tabs_list')).body.error.code).toBe('js_busy');
    await slow;
    expect((await b.call('tabs_list', { scope: 'session' })).isError).toBe(false);
  });

  it('doctor and docs_get answer, and site tools say adapters are gone', async () => {
    const b = await browser();
    expect((await b.call('doctor')).body.javascript).toMatchObject({ state: 'idle' });
    expect((await b.call('docs_get')).isError).toBe(false);
    expect((await b.call('sites_search', { query: 'x' })).body).toEqual({ ok: true, results: [] });
    const run = await b.call('site_run', { site: 'x', tool: 'y' });
    expect(run.isError).toBe(true);
    expect(run.body.error.code).toBe('unknown_site');
  });

  it('are not offered to remote callers', async () => {
    const b = await browser({ server: { caller: 'remote', guest: () => { throw new Error('unused'); } } });
    const r = await b.client.callTool({ name: 'js', arguments: { code: 'return 1' } }).then(x => x.isError ? 'error' : 'ran', () => 'error');
    expect(r).toBe('error');
  });
});
