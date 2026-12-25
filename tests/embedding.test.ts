import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { EXTENSION_STORE_URL } from '../src/host/extension.js';
import { profileDirs } from '../src/host/registration.js';
import { NATIVE_HOST_NAME } from '../src/protocol.js';

describe('embedding BrowserMCP', () => {
  let home: string;
  let dir: string;
  let manifest: string;
  let env: Record<string, string>;
  const cleanup: Array<() => Promise<void>> = [];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermcp-embedding-'));
    dir = path.join(home, 'target');
    manifest = path.join(dir, `${NATIVE_HOST_NAME}.json`);
    // Keep profile discovery via ps away from running browsers.
    env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PATH: home, BROWSERMCP_NO_REGISTER: '0' };
  });
  afterEach(async () => {
    for (const close of cleanup.splice(0)) await close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function child(source: string) {
    return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], { env, encoding: 'utf8' }));
  }

  function register() {
    return child(`
      import { ensureHostRegistered } from './src/host/registration.ts';
      import { inspectLaunch } from './src/host/launch.ts';
      const written = ensureHostRegistered({ targets: [{ browser: 'chrome', dir: ${JSON.stringify(dir)} }] });
      console.log(JSON.stringify({ written, ...inspectLaunch() }));
    `);
  }

  it('lets an embedding app resolve the CLI and the package metadata', () => {
    const { resolve } = createRequire(path.resolve('package.json'));
    expect(resolve('@jackwener/browsermcp/package.json')).toBe(path.resolve('package.json'));
    expect(resolve('@jackwener/browsermcp/cli')).toBe(path.resolve('dist/src/main.js'));
  });

  it('writes a missing manifest and keeps a healthy launcher intact on repeat registration', () => {
    const { written, ready, launcher } = register();
    expect(written).toEqual([manifest]);
    expect(ready).toBe(true);
    expect(JSON.parse(fs.readFileSync(manifest, 'utf8'))).toMatchObject({ name: NATIVE_HOST_NAME, path: launcher, type: 'stdio' });
    const contents = fs.readFileSync(launcher);
    fs.utimesSync(launcher, 1000, 1000);
    const modified = fs.statSync(launcher).mtimeMs;
    expect(register().written).toEqual([]);
    expect(fs.statSync(launcher).mtimeMs).toBe(modified);
    expect(fs.readFileSync(launcher)).toEqual(contents);
  });

  it('repairs a manifest whose launcher is gone', () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(manifest, JSON.stringify({ path: path.join(home, 'gone') }));
    const { written, launcher, ready } = register();
    expect(written).toEqual([manifest]);
    expect(ready).toBe(true);
    expect(JSON.parse(fs.readFileSync(manifest, 'utf8')).path).toBe(launcher);
  });

  it('preserves a manifest pointing to another existing launcher byte for byte', () => {
    const { launcher } = register();
    const other = path.join(home, 'other');
    fs.copyFileSync(launcher, other);
    const original = JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), path: other }, null, 4) + '\n';
    fs.writeFileSync(manifest, original);
    expect.soft(register().written).toEqual([]);
    expect(fs.readFileSync(manifest, 'utf8')).toBe(original);
  });

  it('leaves a launcher without an installation record alone', () => {
    const { launcher } = register();
    fs.rmSync(path.join(home, '.browsermcp', 'installation.json'));
    fs.writeFileSync(launcher, 'my own launcher');
    expect(register().written).toEqual([]);
    expect(fs.readFileSync(launcher, 'utf8')).toBe('my own launcher');
  });

  it('replaces a launcher whose recorded program is gone', () => {
    const { launcher } = register();
    const record = path.join(home, '.browsermcp', 'installation.json');
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), entry: path.join(home, 'gone.js') }));
    fs.writeFileSync(launcher, 'dead');
    expect(register().ready).toBe(true);
  });

  it('keeps the browsers chosen in setup and stays off after uninstall', () => {
    const result = child(`
      import fs from 'node:fs';
      import path from 'node:path';
      import { nativeHostDirs, registerHost, registerAtStartup, unregisterHost } from './src/host/registration.ts';
      const [first, second] = nativeHostDirs();
      const has = () => [first, second].map(({ dir }) => fs.existsSync(path.join(dir, '${NATIVE_HOST_NAME}.json')));
      const steps = {};
      registerHost({ browsers: [second.browser] }); await registerAtStartup(); steps.chosen = has();
      unregisterHost(); await registerAtStartup(); steps.uninstalled = has();
      registerHost({ browsers: [first.browser] }); steps.setup = has();
      fs.rmSync(path.join(first.dir, '${NATIVE_HOST_NAME}.json')); await registerAtStartup(); steps.repaired = has()[0];
      console.log(JSON.stringify(steps));
    `);
    expect(result).toEqual({ chosen: [false, true], uninstalled: [false, false], setup: [true, false], repaired: true });
  });

  it('reads profile paths with spaces from the process list', () => {
    const [short, long] = ['Chrome', 'Chrome Profile'].map(name => path.join(home, name));
    for (const profile of [short, long]) fs.mkdirSync(profile);
    const found = (args: string) => profileDirs(`/opt/chrome --user-data-dir=${args}`);
    expect(found(`${long} --headless`)).toEqual([long]);
    expect(found(long)).toEqual([long]);
    expect(found(`${short} about:blank`)).toEqual([short]);
  });

  it('skips registration when disabled', () => {
    env.BROWSERMCP_NO_REGISTER = '1';
    expect(register().written).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(home, '.browsermcp'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each([false, true])('executes quoted paths with electron=%s', (electron) => {
    const entry = path.join(home, 'app "quoted" Bob\'s $HOME.cjs');
    fs.writeFileSync(entry, 'console.log(JSON.stringify({ args: process.argv.slice(2), flag: process.env.ELECTRON_RUN_AS_NODE ?? null }))');
    const { launcher, ready } = child(`
      ${electron ? "Object.defineProperty(process.versions, 'electron', { value: '32.0.0' });" : ''}
      const { writeLauncher, inspectLaunch } = await import('./src/host/launch.ts');
      writeLauncher(${JSON.stringify(entry)});
      console.log(JSON.stringify(inspectLaunch()));
    `);
    expect(ready).toBe(true);
    const record = JSON.parse(fs.readFileSync(path.join(home, '.browsermcp', 'installation.json'), 'utf8'));
    expect(record.electronRunAsNode).toBe(electron ? true : undefined);
    const output = execFileSync(launcher, ['stdio', entry], { env, encoding: 'utf8' });
    expect(JSON.parse(output)).toEqual({ args: ['stdio', entry], flag: electron ? '1' : null });
  });

  async function connect(onError?: (chunk: Buffer) => void) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.resolve('src/main.ts'), 'stdio'],
      env,
      stderr: 'pipe',
    });
    if (onError) transport.stderr?.on('data', onError);
    const client = new Client({ name: 'embedding-test', version: '1' }, { capabilities: {} });
    cleanup.push(() => client.close());
    await client.connect(transport);
    return client;
  }

  it('serves offline status and includes the extension link in other offline errors', async () => {
    env.BROWSERMCP_NO_REGISTER = '1';
    const client = await connect();
    const status = await client.callTool({ name: 'browser_docs', arguments: { topic: 'status' } });
    expect.soft(status.isError).not.toBe(true);
    const [report] = status.content;
    if (report.type !== 'text') throw new Error('Expected status text');
    expect.soft(JSON.parse(report.text)).toMatchObject({
      ok: false, error: { code: 'host_unavailable' }, status: { extension: { storeUrl: EXTENSION_STORE_URL } },
    });
    const offline = await client.callTool({ name: 'browser_snapshot', arguments: {} });
    expect(offline.isError).toBe(true);
    const [failure] = offline.content;
    if (failure.type !== 'text') throw new Error('Expected error text');
    expect(JSON.parse(failure.text)).toMatchObject({ error: { code: 'host_unavailable', storeUrl: EXTENSION_STORE_URL } });
  });

  it('keeps stdio connected when registration fails', async () => {
    fs.writeFileSync(path.join(home, '.browsermcp'), 'blocked');
    let stderr = '';
    const client = await connect(chunk => { stderr += chunk; });
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain('browser_docs');
    await expect.poll(() => stderr).toMatch(/register|registration|ENOTDIR|EEXIST/i);
  });
});
