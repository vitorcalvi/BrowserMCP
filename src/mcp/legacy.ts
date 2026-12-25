/**
 * The tools of BrowserMCP 0.0.x: `js`, `js_reset`, `doctor`, `docs_get` and the typed tab commands.
 * The host serves every client of a browser, and scripts, or sessions that started before an update, still call these
 * names. They stay callable for local clients but are not listed: agents see the four browser_* tools only.
 * Site adapters no longer exist: sites_search finds nothing and site_run says so.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AgentApi } from '../api/agent.js';
import { ActionError } from '../api/errors.js';
import type { Runtime } from '../runtime/runtime.js';
import { browserHelper, createBrowserCommands } from './legacy-commands.js';
import { JsSession, safeStringify } from './js-session.js';

type Image = { mimeType: string; base64: string };
type Content = Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
type Result = { content: Content; isError?: boolean };

const hidden = new WeakMap<McpServer, Set<string>>();

/** Leave the legacy tools out of tools/list. Call before the first registerTool: the SDK installs its handlers there. */
export function hideLegacyTools(server: McpServer): void {
  const names = new Set<string>();
  hidden.set(server, names);
  const low = server.server;
  const install = low.setRequestHandler.bind(low) as (method: string, handler: (...args: any[]) => any) => void;
  (low as unknown as { setRequestHandler: typeof install }).setRequestHandler = (method, handler) => install(method, method !== 'tools/list' ? handler : async (...args) => {
    const result = await handler(...args) as { tools: Array<{ name: string }> };
    return { ...result, tools: result.tools.filter(tool => !names.has(tool.name)) };
  });
}

export function registerLegacyTools(server: McpServer, deps: {
  rt: Runtime; sessionId: string; api: AgentApi;
  run(fn: () => Promise<Result>, tool?: string): Promise<Result>;
  ok(data: unknown, images?: Image[]): Result;
  signal(ctx: unknown): AbortSignal | undefined;
  docs(name?: string, member?: string): string;
}): void {
  const { rt, sessionId, api, run, ok, signal, docs } = deps;
  const names = hidden.get(server);
  if (!names) throw new Error('hideLegacyTools must run before registerLegacyTools');
  const state = rt.session(sessionId);
  const browser = api.browser;
  const commands = createBrowserCommands(browser);
  const register = (name: string, inputSchema: z.ZodType, call: (input: any, ctx: unknown) => Promise<Result>, tool?: string): void => {
    names.add(name);
    server.registerTool(name, { description: 'BrowserMCP 0.0.x tool, kept for existing clients.', inputSchema: inputSchema as z.ZodObject }, async (input: unknown, ctx: unknown) => run(() => call(input, ctx), tool));
  };

  for (const [name, command] of Object.entries(commands)) register(name, command.inputSchema, async input => {
    if ([state.js, state.legacyJs].some(js => js && js.status().state !== 'idle')) throw new ActionError('js_busy', 'JavaScript or dispatched API work is still running.', 'Wait for js to finish before using a typed browser command.');
    const { image, ...result } = await command.call(input) as Record<string, unknown> & { image?: Image };
    return ok(result, image ? [image] : []);
  });

  // Its own REPL: the old globals (browser, agent, helper) and none of the new ones (page, user, session), whose names old code may declare.
  const session = (): JsSession => state.legacyJs ??= new JsSession(
    { browser, helper: browserHelper(commands), agent: { browser, browsers: { getDefault: async () => browser } }, session: { id: sessionId } },
    async () => { if (rt.hasFeature('streams')) await rt.browserCommand('streams-reset', { session: `mcp:${sessionId}` }); });
  register('js', z.object({ code: z.string(), timeoutMs: z.number().int().min(1).max(1_800_000).default(300_000), maxChars: z.number().int().min(1000).max(120_000).default(12_000) }), async ({ code, timeoutMs, maxChars }, ctx) => {
    const r = await session().run(code, { timeoutMs, signal: signal(ctx) });
    const e = r.error;
    const body = e
      ? { ok: false, error: { code: e.code ?? 'js_error', message: e.message, ...(e.hint && { hint: e.hint }), ...e.data, ...(!e.code && e.stack && { stack: e.stack.split('\n').slice(0, 4).join('\n') }) } }
      : { ok: true, value: r.value ?? null };
    const content: Content = [{ type: 'text', text: safeStringify(body, maxChars) }];
    if (r.writes.length) content.push({ type: 'text', text: r.writes.join('\n') });
    for (const img of r.images) content.push({ type: 'image', data: img.base64, mimeType: img.mimeType });
    return { content, isError: Boolean(e) };
  });
  register('js_reset', z.object({}), async () => ok(state.legacyJs?.reset() ?? { reset: true, pendingCalls: 0 }));
  register('doctor', z.object({}), async () => ok({ ...rt.doctor(), javascript: state.legacyJs?.status() ?? { state: 'idle', generation: 0, pendingCalls: 0 } }), 'browser_docs');
  register('docs_get', z.object({ name: z.string().optional(), member: z.string().optional() }), async ({ name, member }) => ok(docs(name, member)), 'browser_docs');
  register('sites_search', z.object({ query: z.string().optional(), limit: z.number().optional() }), async ({ query }) => ok(query?.trim() ? { results: [] } : { sites: [] }), 'browser_docs');
  register('site_run', z.looseObject({}), async () => { throw new ActionError('unknown_site', 'Site adapters were removed in BrowserMCP 0.1.', 'Use the browser tools: browser_run_code (Playwright API) or js.'); }, 'browser_docs');
}
