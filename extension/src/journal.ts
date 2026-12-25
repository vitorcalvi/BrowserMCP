// Derived from OpenCLI (https://github.com/jackwener/OpenCLI), Apache-2.0. Adapted for browsermcp.
/**
 * Command journal — the executor-side half of the transport's retry contract.
 *
 * The host retries a failed transport attempt with the SAME command id; this
 * journal makes that retry safe by making execution idempotent per id:
 *
 * - a command currently executing attaches to the in-flight promise;
 * - a completed command replays its recorded Result instead of re-executing;
 * - a command that started but never finished (service worker died mid-way)
 *   reports `command_lost` instead of silently re-executing a write.
 *
 * Persisted in chrome.storage.session: survives service-worker restarts,
 * cleared when the browser exits — exactly the lifetime of "results a retry
 * might still ask for". When storage is unavailable
 * the journal degrades to in-memory only.
 */

import type { Command, Result } from '../../src/protocol.js';

const JOURNAL_KEY = 'browsermcp_command_journal_v1';
const JOURNAL_MAX_ENTRIES = 64;
/** Results larger than this are not recorded; a replayed id re-fails honestly. */
const JOURNAL_RESULT_MAX_BYTES = 64 * 1024;

type JournalEntry =
  | { status: 'started'; ts: number }
  | { status: 'done'; ts: number; result?: Result };

type JournalMap = Record<string, JournalEntry>;

let cache: Promise<JournalMap> | null = null;
let pendingWrite: Promise<void> | null = null;
let writeQueue: Promise<void> = Promise.resolve();
const inFlight = new Map<string, Promise<Result>>();

async function load(): Promise<JournalMap> {
  try {
    const stored = await chrome.storage.session.get(JOURNAL_KEY);
    return (stored?.[JOURNAL_KEY] as JournalMap | undefined) ?? {};
  } catch {
    return {};
  }
}

function persist(journal: JournalMap): Promise<void> {
  // Share a write until its snapshot is taken. Later mutations need a new write.
  if (pendingWrite) return pendingWrite;
  writeQueue = writeQueue.then(async () => {
    pendingWrite = null;
    const snapshot = { ...journal };
    try {
      await chrome.storage.session.set({ [JOURNAL_KEY]: snapshot });
    } catch {
      // Storage unavailable — journal stays in-memory for this worker's lifetime.
    }
  });
  pendingWrite = writeQueue;
  return writeQueue;
}

function trim(journal: JournalMap): void {
  const ids = Object.keys(journal);
  if (ids.length <= JOURNAL_MAX_ENTRIES) return;
  ids.sort((a, b) => journal[a].ts - journal[b].ts);
  for (const id of ids.slice(0, ids.length - JOURNAL_MAX_ENTRIES)) delete journal[id];
}

function resultByteLength(result: Result): number {
  try {
    const json = JSON.stringify(result);
    return json.length > JOURNAL_RESULT_MAX_BYTES ? json.length : new TextEncoder().encode(json).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

const UNKNOWN_OUTCOME_HINT =
  'Inspect the browser/session state before retrying. Do not blindly re-run write commands such as navigate, click, type, or eval.';

/**
 * Execute a command exactly once per id. Duplicate deliveries of the same id
 * (transport retries after a dropped connection) replay the recorded outcome.
 */
export async function executeWithJournal(
  cmd: Command,
  execute: (cmd: Command) => Promise<Result>,
): Promise<Result> {
  const id = cmd.id;
  if (!id || cmd.action === 'ping') return execute(cmd);

  const running = inFlight.get(id);
  if (running) return running;

  // Register in-flight SYNCHRONOUSLY (before any await) so a duplicate
  // arriving in the same tick attaches here instead of racing past the
  // journal check and misreading our own 'started' marker as a lost command.
  const run = (async (): Promise<Result> => {
    const journal = await (cache ??= load());
    const entry = journal[id];
    if (entry?.status === 'done') {
      if (entry.result) return entry.result;
      return {
        id,
        ok: false,
        errorCode: 'result_evicted',
        error: 'Command already executed, but its result was too large to record for replay.',
        errorHint: UNKNOWN_OUTCOME_HINT,
      };
    }
    if (entry?.status === 'started') {
      return {
        id,
        ok: false,
        errorCode: 'command_lost',
        error: 'Command was interrupted mid-execution (extension or browser restarted); it may or may not have applied.',
        errorHint: UNKNOWN_OUTCOME_HINT,
      };
    }

    journal[id] = { status: 'started', ts: Date.now() };
    trim(journal);
    await persist(journal);
    let result: Result;
    try {
      result = await execute(cmd);
    } catch (err) {
      result = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    journal[id] = resultByteLength(result) <= JOURNAL_RESULT_MAX_BYTES
      ? { status: 'done', ts: Date.now(), result }
      : { status: 'done', ts: Date.now() };
    await persist(journal);
    return result;
  })();

  inFlight.set(id, run);
  try {
    return await run;
  } finally {
    inFlight.delete(id);
  }
}

export const __test__ = {
  reset(): void {
    cache = null;
    pendingWrite = null;
    inFlight.clear();
    writeQueue = Promise.resolve();
  },
};
