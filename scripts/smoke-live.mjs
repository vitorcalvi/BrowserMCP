// BrowserMCP live test against the developer's own Chrome with the extension.
// It touches only the tab it opens, checks that no other tab was closed, and cleans up even when a check throws.
// Usage: node scripts/smoke-live.mjs [-- <server command> [args]]   (default: this checkout's dist)
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, '..');
const MANIFEST = JSON.parse(readFileSync(join(REPO, 'extension', 'manifest.json'), 'utf8'));
const EXPECTED_VERSION = MANIFEST.version;

const sep = process.argv.indexOf('--');
let serverCommand, serverArgs;
if (sep !== -1) {
  const parts = process.argv.slice(sep + 1).filter(Boolean);
  serverCommand = parts[0];
  serverArgs = parts.slice(1);
} else {
  serverCommand = 'node';
  serverArgs = [join(REPO, 'dist/src/main.js'), 'stdio'];
}

// A blocked navigation hangs for 15 s or more. A busy Chrome can need several seconds for one page, so single
// navigations get this limit; speed itself is checked by medians.
const STUCK_MS = 10_000;

const res = [];
function ck(name, ok, info = '') {
  res.push(ok);
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (info === '' ? '' : ' - ' + String(info).slice(0, 400)));
}

function runResult(r) {
  const text = r.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  const images = r.content.filter(c => c.type === 'image').map(c => c.type);
  if (r.isError) return { text, value: undefined, isError: true, images };
  const m = /^### Result\n([\s\S]*?)(?=\n\n### |$)/m.exec(text);
  let value;
  if (m) { try { value = JSON.parse(m[1]); } catch { value = m[1]; } }
  else { value = text; }
  return { text, value, isError: false, images };
}

async function runCode(code) {
  return runResult(await client.callTool({ name: 'browser_run_code', arguments: { code } }));
}

async function eq(name, code, want) {
  const { value, isError } = await runCode(code);
  const ok = !isError && value === want;
  ck(name, ok, ok ? '' : value);
}

let client;
let srv;
let U;

async function tabs() {
  const { value } = await runCode('(await chrome.call("tabs.query",[{}])).map(t=>({id:t.id,url:t.url}))');
  if (!Array.isArray(value)) throw new Error('Could not list tabs: ' + String(value));
  return value;
}

try {
  srv = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/back') { res.writeHead(302, { Location: '/a' }); res.end(); return; }
    let body = { '/api': '{"n":7}', '/frame': '<button onclick="this.textContent=\'framed\'">In frame</button>' }[pathname.split('?')[0]];
    if (body === undefined) body = `<!doctype html><title>T ${pathname}</title><h1>Ready</h1><label>Name <input id=n></label><label>City <select id=c><option>Paris<option>Lisbon</select></label><label><input type=checkbox id=k>Agree</label><button onclick="document.querySelector('h1').textContent='Hi '+n.value+' '+c.value+' '+k.checked;console.log('saved')">Save</button><button onclick="document.querySelector('h1').textContent=confirm('Sure?')?'yes':'no'">Ask</button><iframe src="/frame"></iframe><script>if(location.pathname=='/dirty'){addEventListener('beforeunload',e=>{e.preventDefault();e.returnValue='x'})}</script>`;
    const b = Buffer.from(body);
    res.writeHead(200, { 'Content-Type': pathname.startsWith('/api') ? 'application/json' : 'text/html', 'Content-Length': b.length });
    res.end(b);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  U = `http://127.0.0.1:${srv.address().port}`;

  client = new Client({ name: 'smoke-live', version: '1' });
  await client.connect(new StdioClientTransport({ command: serverCommand, args: serverArgs, stderr: 'inherit' }));

  const status = JSON.parse((await client.callTool({ name: 'browser_docs', arguments: { topic: 'status' } })).content[0].text);
  ck(`extension ${EXPECTED_VERSION} connected`, status.extension.version === EXPECTED_VERSION && Boolean(status.extension.protocolMatches), status.extension.version);

  const tools = (await client.listTools()).tools.map(t => t.name);
  ck('4 tools listed', tools.length === 4 && ['browser_run_code', 'browser_snapshot', 'browser_tabs', 'browser_docs'].every(t => tools.includes(t)), tools.join(','));

  const before = await tabs();

  await eq('open page', `await page.goto("${U}/a"); await page.title()`, 'T /a');
  await eq('fill, select, check, click', `await page.getByLabel("Name").fill("Ana"); await page.getByLabel("City").selectOption("Lisbon"); await page.getByLabel("Agree").check(); await page.getByRole("button",{name:"Save"}).click(); await page.locator("h1").textContent()`, 'Hi Ana Lisbon true');
  await eq('iframe click', 'const f=page.frameLocator("iframe").getByRole("button"); await f.click(); await f.textContent()', 'framed');
  await eq('confirm dialog', 'page.once("dialog",d=>d.accept()); await page.getByRole("button",{name:"Ask"}).click(); await expect(page.locator("h1")).toHaveText("yes"); await page.locator("h1").textContent()', 'yes');
  await eq('page fetch', `await page.evaluate(async()=>(await (await fetch("/api")).json()).n)`, 7);

  const snap = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  const snapText = snap.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  ck('snapshot tool', !snap.isError && snapText.includes('Save') && snapText.includes('ref='), snap.isError ? snapText : '');

  const tabsList = await client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });
  const tabsText = tabsList.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  ck('tabs tool', !tabsList.isError && tabsText.includes(U), tabsList.isError ? tabsText : '');

  const shot = await runCode('await page.screenshot()');
  ck('screenshot', !shot.isError && shot.images.length > 0, shot.images.length ? '' : shot.text);

  const perf = await runCode(`await page.goto("${U}/b"); const T={}; const tm=async(k,f)=>{const a=[];for(let i=0;i<5;i++){const s=performance.now();await f();a.push(performance.now()-s)}a.sort((x,y)=>x-y);T[k]=Math.round(a[2])}; await tm("reload",()=>page.reload()); const bk=[],fw=[]; for(let i=0;i<5;i++){let s=performance.now();await page.goBack();bk.push(performance.now()-s);s=performance.now();await page.goForward();fw.push(performance.now()-s)} T.back=Math.round(bk.sort((a,b)=>a-b)[2]);T.forward=Math.round(fw.sort((a,b)=>a-b)[2]); T.url=page.url(); T`);
  ck('reload/back/forward ms (median of 5)', perf.value && typeof perf.value === 'object' && String(perf.value.url).endsWith('/b') && Math.max(perf.value.reload, perf.value.back, perf.value.forward) < 400, JSON.stringify(perf.value));

  const redir = await runCode(`await page.goto("${U}/a"); const s1=performance.now(); await page.goto("${U}/back"); [page.url().endsWith("/a"),Math.round(performance.now()-s1)]`);
  ck('redirect to same page returns', Array.isArray(redir.value) && redir.value[0] === true && typeof redir.value[1] === 'number' && redir.value[1] < STUCK_MS, JSON.stringify(redir.value));

  const arm = 'await page.getByLabel("Name").click(); await page.keyboard.type("x"); const z=performance.now();';
  for (const [k, act] of [['reload', 'await page.reload()'], ['goto', `await page.goto("${U}/a")`], ['close', 'await page.close()']]) {
    const v = await runCode(`{ if (page.isClosed()) throw 1; await page.goto("${U}/dirty"); ${arm}${act}; globalThis.ms=Math.round(performance.now()-z) } ms`);
    ck(`"Leave site?" does not block ${k}`, typeof v.value === 'number' && v.value < STUCK_MS, `${JSON.stringify(v.value)} ms`);
  }

  // The unlisted 0.0.x tools must keep answering local clients.
  const old = await client.callTool({ name: 'js', arguments: { code: `const T=await browser.tabs.new("${U}/old"); const q=[await T.evaluate(()=>document.title),(await T.observe({mode:"state"})).state.includes("Save")]; await T.close(); q` } });
  const oldText = old.content[0]?.text ?? '';
  ck('old js tool', oldText.split('\n')[0].includes('["T /old",true]'), oldText);

  await runCode('if(!page.isClosed()) await page.close(); 1');

  const after = await tabs();
  ck('no tabs left behind, none of yours closed', before.every(b => after.some(a => a.id === b.id)) && !after.some(a => a.url?.startsWith(U)), `${before.length} tabs before, ${after.length} after`);

  console.log(`${res.filter(Boolean).length}/${res.length} passed`);
  process.exitCode = res.every(Boolean) ? 0 : 1;
} finally {
  await runCode('if (!page.isClosed()) await page.close(); 1').catch(() => {});
  await client?.close();
  srv?.closeAllConnections();
  srv?.close();
}
