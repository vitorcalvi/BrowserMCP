/** One stable entrypoint shared by Native Messaging and MCP clients. */
import fs from 'node:fs';
import path from 'node:path';
import { BROWSERMCP_DIR } from '../lib/paths.js';

type Installation = { node: string; entry: string; electronRunAsNode?: true };
export const LAUNCHER_PATH = path.join(BROWSERMCP_DIR, 'bin', `browsermcp-launcher${process.platform === 'win32' ? '.cmd' : ''}`);
const INSTALLATION_FILE = path.join(BROWSERMCP_DIR, 'installation.json');

/** Keep Homebrew's formula alias, but only when it names the file actually being installed. */
function stablePath(file: string): string {
  const match = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/.exec(file);
  if (match) {
    const candidate = `${match[1]}/opt/${match[2]}/${match[3]}`;
    try { if (fs.realpathSync(candidate) === fs.realpathSync(file)) return candidate; } catch { /* use the known path */ }
  }
  return file;
}

function renderLauncher({ node, entry, electronRunAsNode }: Installation): string {
  if (process.platform === 'win32') {
    const quote = (value: string): string => `"${value.replaceAll('%', '%%')}"`;
    // Chrome supplies its extension origin (and sometimes a window handle), not a mode.
    return ['@echo off', 'setlocal DisableDelayedExpansion',
      ...(electronRunAsNode ? ['set ELECTRON_RUN_AS_NODE=1'] : []),
      `if not exist ${quote(node)} (`, '  echo [browsermcp] Node runtime missing. Reinstall Node and run browsermcp setup. 1>&2', '  exit /b 1', ')',
      `if not exist ${quote(entry)} (`, '  echo [browsermcp] Program entry missing. Reinstall browsermcp and run browsermcp setup. 1>&2', '  exit /b 1', ')',
      'if "%~1"=="stdio" goto stdio',
      `${quote(node)} ${quote(entry)} host %*`, 'exit /b %errorlevel%',
      ':stdio', `${quote(node)} ${quote(entry)} %*`, 'exit /b %errorlevel%', ''].join('\r\n');
  }
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh
${electronRunAsNode ? 'export ELECTRON_RUN_AS_NODE=1\n' : ''}node=${quote(node)}
entry=${quote(entry)}
if [ ! -x "$node" ]; then
  printf '%s\\n' "[browsermcp] Node runtime missing or not executable: $node. Reinstall Node and run browsermcp setup." >&2
  exit 1
fi
if [ ! -r "$entry" ]; then
  printf '%s\\n' "[browsermcp] Program entry missing or unreadable: $entry. Reinstall browsermcp and run browsermcp setup." >&2
  exit 1
fi
if [ "\${1-}" = stdio ]; then
  exec "$node" "$entry" "$@"
fi
exec "$node" "$entry" host "$@"
`;
}

function readableFile(file: string, executable = false): void {
  if (!fs.statSync(file).isFile()) throw new Error('not a file');
  fs.accessSync(file, executable && process.platform !== 'win32' ? fs.constants.R_OK | fs.constants.X_OK : fs.constants.R_OK);
}

export function writeLauncher(main: string): string {
  const installation: Installation = {
    node: stablePath(process.execPath),
    entry: stablePath(main),
    ...(process.versions.electron ? { electronRunAsNode: true } : {}),
  };
  readableFile(installation.node, true);
  readableFile(installation.entry);
  fs.mkdirSync(path.dirname(LAUNCHER_PATH), { recursive: true });
  const temporary = `${LAUNCHER_PATH}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, renderLauncher(installation), { mode: 0o755 });
    fs.renameSync(temporary, LAUNCHER_PATH);
  } finally { fs.rmSync(temporary, { force: true }); }
  fs.writeFileSync(INSTALLATION_FILE, JSON.stringify(installation, null, 2) + '\n');
  return LAUNCHER_PATH;
}

export type LaunchHealth = { ready: boolean; launcher: string; node?: string; entry?: string; errors: string[] };

/** True when the launcher cannot start. One without a usable record may still work, so automatic repair leaves it alone. */
export function launcherIsDead(): boolean {
  return !fs.existsSync(LAUNCHER_PATH) || inspectLaunch().errors.some((e) => /^(Node runtime|Program entry) missing/.test(e));
}

/** Inspect next-start dependencies even while a previous host process is still healthy. */
export function inspectLaunch(): LaunchHealth {
  const result: LaunchHealth = { ready: false, launcher: LAUNCHER_PATH, errors: [] };
  let installation: Installation;
  try {
    installation = JSON.parse(fs.readFileSync(INSTALLATION_FILE, 'utf8')) as Installation;
    if (installation.electronRunAsNode !== undefined && installation.electronRunAsNode !== true) throw new Error('invalid Electron flag');
    if (typeof installation.node !== 'string' || !path.isAbsolute(installation.node) || typeof installation.entry !== 'string' || !path.isAbsolute(installation.entry)) throw new Error('invalid paths');
  } catch {
    result.errors.push(`Installation record missing or invalid: ${INSTALLATION_FILE}`);
    return result;
  }
  result.node = installation.node;
  result.entry = installation.entry;
  for (const [label, file, executable] of [
    ['Node runtime', installation.node, true], ['Program entry', installation.entry, false], ['Launcher', LAUNCHER_PATH, true],
  ] as const) {
    try { readableFile(file, executable); }
    catch { result.errors.push(`${label} missing or inaccessible: ${file}`); }
  }
  try {
    if (fs.readFileSync(LAUNCHER_PATH, 'utf8') !== renderLauncher(installation)) result.errors.push('Launcher does not match the installation record.');
  } catch { /* reported above */ }
  result.ready = result.errors.length === 0;
  return result;
}
