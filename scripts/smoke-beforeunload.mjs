// Run after build. Use only full Chromium from Playwright's cache and a disposable profile.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { ExtensionBridge } from '../dist/src/host/bridge.js';
import { NativeChannel, FrameDecoder, encodeFrame } from '../dist/src/host/native-messaging.js';
import { PROTOCOL_REVISION } from '../dist/src/protocol.js';

const expected = chromium.executablePath();
const cache = join(homedir(), 'Library/Caches/ms-playwright');
const suffix = expected.split(/\/chromium-\d+\//)[1];
const executablePath = (await readdir(cache)).filter(name => /^chromium-\d+$/.test(name))
  .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  .map(name => join(cache, name, suffix)).find(existsSync);
assert(executablePath, 'No full Playwright Chromium in ' + cache);

let documentId = 0;
const fixture = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><title>Guard ${++documentId}</title>
    <style>iframe,button{position:fixed;inset:0;border:0;width:100%;height:100%}</style>
    ${req.url === '/child' ? '<button onclick="window.clicked=event.isTrusted">Activate</button>' : '<iframe src="/child"></iframe>'}
    <script>
      function guard(e) { e.preventDefault(); e.returnValue = true; }
      addEventListener('beforeunload', guard);
      addEventListener('beforeunload', guard, true);
      window.onbeforeunload = guard;
    </script>`);
});

const scratch = await mkdtemp(join(tmpdir(), 'browsermcp-unload-'));
const ext = join(scratch, 'extension');
let context, channel;
try {
  await cp('extension/dist', ext, { recursive: true });
  await build({ entryPoints: ['extension/src/background.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'chrome120', outfile: join(ext, 'background.js'),
    plugins: [{ name: 'isolated-native-port', setup(b) {
      b.onLoad({ filter: /extension\/src\/native\.ts$/ }, () => ({ contents: `
        export class NativeHost {
          constructor(handler) { globalThis.__command = handler; }
          connect() { return true; }
          event() {}
        }` }));
    } }],
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + fixture.address().port;
  context = await chromium.launchPersistentContext(join(scratch, 'profile'), {
    executablePath, headless: false,
    args: ['--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await worker.evaluate(() => {
    globalThis.dialogs = [];
    chrome.debugger.onEvent.addListener((_, method, params) => {
      if (method === 'Page.javascriptDialogOpening') globalThis.dialogs.push(params.type);
    });
  });

  const incoming = new PassThrough(), outgoing = new PassThrough();
  channel = new NativeChannel(incoming, outgoing);
  const decoder = new FrameDecoder();
  outgoing.on('data', bytes => {
    for (const { command } of decoder.push(bytes)) {
      void worker.evaluate(c => globalThis.__command(c), command)
        .catch(error => ({ id: command.id, ok: false, error: String(error) }))
        .then(result => incoming.write(encodeFrame({ type: 'result', result })));
    }
  });
  const bridge = new ExtensionBridge(channel);
  incoming.write(encodeFrame({ type: 'hello', browserId: 'unload', extensionVersion: 'smoke', protocolRevision: PROTOCOL_REVISION }));
  const send = (action, params) => bridge.send(action, { session: 'unload', ...params }, { timeoutMs: 10_000 });
  const { page } = await send('tabs', { op: 'new', url: origin + '/a' });
  const cdp = async (cdpMethod, cdpParams) => (await send('cdp', { page, cdpMethod, cdpParams })).data;
  const evaluate = async expression => (await cdp('Runtime.evaluate', { expression })).result.value;
  for (const op of ['goto', 'reload', 'close']) {
    for (const type of ['mousePressed', 'mouseReleased'])
      await cdp('Input.dispatchMouseEvent', { type, x: 20, y: 20, button: 'left', clickCount: 1 });
    assert.equal(await evaluate('frames[0].clicked && navigator.userActivation.hasBeenActive && frames[0].navigator.userActivation.hasBeenActive && !!onbeforeunload && !!frames[0].onbeforeunload'), true, 'Expected trusted click and armed documents');
    const title = await evaluate('document.title');
    const start = performance.now();
    const { data } = op === 'goto' ? await send('navigate', { page, url: origin + '/b' })
      : op === 'reload' ? await send('history', { page, historyOp: op })
      : await send('tabs', { page, op });
    console.log(op, Math.round(performance.now() - start), 'ms');
    assert.deepEqual(await worker.evaluate(() => globalThis.dialogs), []);
    if (op === 'close') {
      assert.equal(data.closed, true);
      assert.equal(await worker.evaluate(async page => (await chrome.tabs.query({})).some(t => String(t.id) === page), page), false);
    } else {
      assert.equal(data.timedOut, false);
      assert.equal(data.url, origin + '/b');
      assert.notEqual(await evaluate('document.title'), title);
    }
  }
} finally {
  channel?.close();
  try { await context?.close(); }
  finally {
    await new Promise(resolve => fixture.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  }
}
