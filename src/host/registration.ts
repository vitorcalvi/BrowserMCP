/** Register the local Native Messaging host Chrome uses to start the runtime. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST_NAME } from '../protocol.js';
import { writeLauncher, launcherIsDead, LAUNCHER_PATH } from './launch.js';
import { BROWSERMCP_DIR } from '../lib/paths.js';
import { EXTENSION_ID } from './extension.js';

const MANIFEST_FILENAME = `${NATIVE_HOST_NAME}.json`;
/** Left by `uninstall`: starting an MCP client must not register the browser again. `setup` removes it. */
const UNINSTALLED_FILE = path.join(BROWSERMCP_DIR, 'uninstalled');

type Target = { browser: string; dir: string };
type SetupOptions = { browsers?: string[]; userDataDirs?: string[] };

export function projectRoot(): string {
  // walk up from this file to the nearest package.json that is ours (works from src/ under tsx and from dist/src/)
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const pkg = path.join(dir, 'package.json');
    try { if ((JSON.parse(fs.readFileSync(pkg, 'utf8')) as { name?: string }).name === '@jackwener/browsermcp') return dir; } catch { /* keep walking */ }
    dir = path.dirname(dir);
  }
  throw new Error('browsermcp project root not found');
}
export function extensionDir(): string {
  const root = projectRoot();
  const dist = path.join(root, 'extension', 'dist');
  return fs.existsSync(path.join(dist, 'manifest.json')) ? dist : path.join(root, 'extension');
}

export function nativeHostDirs(): Target[] {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return [
      { browser: 'chrome', dir: path.join(base, 'Google', 'Chrome', 'NativeMessagingHosts') },
      { browser: 'chrome-beta', dir: path.join(base, 'Google', 'Chrome Beta', 'NativeMessagingHosts') },
      { browser: 'chrome-canary', dir: path.join(base, 'Google', 'Chrome Canary', 'NativeMessagingHosts') },
      { browser: 'chrome-for-testing', dir: path.join(base, 'Google', 'Chrome for Testing', 'NativeMessagingHosts') },
      { browser: 'chromium', dir: path.join(base, 'Chromium', 'NativeMessagingHosts') },
      { browser: 'edge', dir: path.join(base, 'Microsoft Edge', 'NativeMessagingHosts') },
      { browser: 'brave', dir: path.join(base, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts') },
      { browser: 'arc', dir: path.join(base, 'Arc', 'User Data', 'NativeMessagingHosts') },
    ];
  }
  if (process.platform === 'linux') {
    const base = path.join(home, '.config');
    return [
      { browser: 'chrome', dir: path.join(base, 'google-chrome', 'NativeMessagingHosts') },
      { browser: 'chromium', dir: path.join(base, 'chromium', 'NativeMessagingHosts') },
      { browser: 'edge', dir: path.join(base, 'microsoft-edge', 'NativeMessagingHosts') },
      { browser: 'brave', dir: path.join(base, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts') },
    ];
  }
  return [{ browser: 'chrome', dir: path.join(process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'browsermcp') }];
}

/**
 * Profiles of Chromium browsers running right now with a custom --user-data-dir (Chrome for Testing, dev profiles,
 * test harnesses). Chrome resolves user-level Native Messaging hosts under that directory, so the manifest must be
 * written there too — the single most common reason initial setup "did nothing".
 */
export function profileDirs(out: string): string[] {
  const dirs = new Set<string>();
  for (const line of out.split('\n')) {
    if (!/chrome|chromium|edge|brave/i.test(line)) continue;
    // `ps` drops quotes: a path with spaces ends at the next option or the end of the line.
    const d = [/--user-data-dir="([^"]+)"/, /--user-data-dir=(.+?)(?= --|$)/, /--user-data-dir=(\S+)/]
      .map((pattern) => pattern.exec(line)?.[1].trimEnd()).find((dir) => dir && fs.existsSync(dir));
    if (d) dirs.add(d);
  }
  return [...dirs];
}

const psOptions = { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 3000 } as const;
const psArgs = ['ax', '-o', 'command'];

export function runningProfileDirs(): string[] {
  if (process.platform === 'win32') return [];
  try { return profileDirs(execFileSync('ps', psArgs, { ...psOptions, stdio: 'pipe' })); }
  catch { return []; }
}

export async function runningProfileDirsAsync(): Promise<string[]> {
  if (process.platform === 'win32') return [];
  try { return profileDirs((await promisify(execFile)('ps', psArgs, psOptions)).stdout); }
  catch { return []; }
}

function targetList(opts: SetupOptions, running: string[]): Target[] {
  const supported = nativeHostDirs();
  const unknown = opts.browsers?.filter((browser) => !supported.some((target) => target.browser === browser));
  if (unknown?.length) throw new Error(`Unknown browser(s): ${unknown.join(', ')}. Supported: ${supported.map((target) => target.browser).join(', ')}.`);
  // Always register Chrome, even before first launch, plus detected or requested browsers.
  const browsers = supported.filter(({ browser, dir }) => opts.browsers
    ? opts.browsers.includes(browser)
    : browser === 'chrome' || fs.existsSync(path.dirname(dir)));
  const profiles = new Set([...(opts.userDataDirs ?? []), ...running]);
  return [...browsers, ...[...profiles].map((d) => ({ browser: `profile:${d}`, dir: path.join(d, 'NativeMessagingHosts') }))];
}

function needsManifest(file: string): boolean {
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof manifest?.path === 'string' && !fs.existsSync(manifest.path);
  } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT'; }
}

function register(destinations: Target[], repairOnly: boolean) {
  const launcher = repairOnly && !launcherIsDead() ? LAUNCHER_PATH : writeLauncher(path.join(projectRoot(), 'dist', 'src', 'main.js'));
  const manifest = { name: NATIVE_HOST_NAME, description: 'BrowserMCP browser runtime host', path: launcher, type: 'stdio', allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] };
  const manifests: Array<{ browser: string; file: string; written: boolean }> = [];
  for (const { browser, dir } of destinations) {
    const file = path.join(dir, MANIFEST_FILENAME);
    if (repairOnly && !needsManifest(file)) continue;
    if (process.platform === 'win32' && dir === nativeHostDirs()[0].dir) {
      execFileSync('reg', ['add', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`, '/ve', '/t', 'REG_SZ', '/d', file, '/f'], { stdio: 'pipe' });
    }
    // Written last: a failed registry write is tried again at the next start.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
    manifests.push({ browser, file, written: true });
  }
  return { launcher, manifests };
}

export function registerHost(opts: SetupOptions = {}) {
  const result = register(targetList(opts, runningProfileDirs()), false);
  fs.rmSync(UNINSTALLED_FILE, { force: true });
  return result;
}

export function ensureHostRegistered(opts: { targets?: Target[] } = {}): string[] {
  if (process.env.BROWSERMCP_NO_REGISTER === '1') return [];
  return register(opts.targets ?? targetList({}, runningProfileDirs()), true).manifests.filter(m => m.written).map(m => m.file);
}

export async function registerAtStartup(): Promise<void> {
  if (process.env.BROWSERMCP_NO_REGISTER === '1' || fs.existsSync(UNINSTALLED_FILE)) return;
  const targets = targetList({}, await runningProfileDirsAsync());
  const isProfile = (t: Target) => t.browser.startsWith('profile:');
  const registered = targets.filter((t) => !isProfile(t) && fs.existsSync(path.join(t.dir, MANIFEST_FILENAME)));
  // Setup may have been run for some browsers only: repair those, add no others.
  ensureHostRegistered({ targets: registered.length ? [...registered, ...targets.filter(isProfile)] : targets });
}

export function unregisterHost(): string[] {
  fs.mkdirSync(BROWSERMCP_DIR, { recursive: true });
  fs.writeFileSync(UNINSTALLED_FILE, '');
  const removed: string[] = [];
  for (const { dir } of [...nativeHostDirs(), ...runningProfileDirs().map((d) => ({ dir: path.join(d, 'NativeMessagingHosts') }))]) {
    const file = path.join(dir, `${NATIVE_HOST_NAME}.json`);
    if (fs.existsSync(file)) { fs.rmSync(file); removed.push(file); }
  }
  return removed;
}
