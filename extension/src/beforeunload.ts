import { ensureAttached, expectUnload, getDialog, handleDialog, oopifSessions, sendDebuggerCommand } from './cdp';

type Frame = { frame: { id: string }; childFrames?: Frame[] };
type Remote = { objectId?: string };
type Listener = { type: string; useCapture: boolean; handler?: Remote; originalHandler?: Remote };

let sequence = 0;

export async function disarmBeforeUnload(tabId: number): Promise<number> {
  const objectGroup = 'beforeunload-' + ++sequence;
  const targets: chrome.debugger.Debuggee[] = [];
  const deadline = Date.now() + 1500;
  let removed = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;

  async function inspect(target: chrome.debugger.Debuggee) {
    targets.push(target);
    const send = <T>(method: string, params?: Record<string, unknown>) => {
      const remaining = deadline - Date.now();
      if (stopped || remaining <= 0) throw new Error('Unload deadline elapsed');
      return sendDebuggerCommand<T>(target, method, params, remaining);
    };
    async function clear(frameId?: string) {
      let win: Remote;
      if (frameId) {
        const owner = await send<{ backendNodeId: number }>('DOM.getFrameOwner', { frameId });
        const { node } = await send<{ node: { contentDocument?: { backendNodeId: number } } }>('DOM.describeNode', { backendNodeId: owner.backendNodeId });
        if (!node.contentDocument) return;
        const { object } = await send<{ object: Remote }>('DOM.resolveNode', { backendNodeId: node.contentDocument.backendNodeId, objectGroup });
        win = (await send<{ result: Remote }>('Runtime.callFunctionOn', {
          objectId: object.objectId, objectGroup, functionDeclaration: 'function(){ return this.defaultView; }',
        })).result;
      } else {
        win = (await send<{ result: Remote }>('Runtime.evaluate', { expression: 'window', objectGroup })).result;
      }
      if (!win.objectId) return;
      const { listeners } = await send<{ listeners: Listener[] }>('DOMDebugger.getEventListeners', { objectId: win.objectId });
      const unload = listeners.filter(l => l.type === 'beforeunload');
      if (!unload.length) return;
      const args = unload.flatMap(l => {
        const objectId = l.originalHandler?.objectId ?? l.handler?.objectId;
        return objectId ? [{ objectId }, { value: l.useCapture }] : [];
      });
      const result = await send<{ exceptionDetails?: unknown }>('Runtime.callFunctionOn', {
        objectId: win.objectId, objectGroup, arguments: args, returnByValue: true,
        functionDeclaration: `function(...args) {
          const remove = this.EventTarget.prototype.removeEventListener;
          for (let i = 0; i < args.length; i += 2) remove.call(this, 'beforeunload', args[i], args[i+1]);
          this.onbeforeunload = null;
        }`,
      });
      if (!result.exceptionDetails) removed += args.length / 2;
    }
    async function children(node: Frame): Promise<void> {
      await Promise.allSettled((node.childFrames ?? []).flatMap(child => [clear(child.frame.id), children(child)]));
    }
    await Promise.allSettled([clear(), send<{ frameTree: Frame }>('Page.getFrameTree').then(r => children(r.frameTree))]);
  }

  async function run() {
    await ensureAttached(tabId);
    if (stopped) return;
    await Promise.allSettled([inspect({ tabId }), ...oopifSessions(tabId).map(({ sessionId }) => inspect({ tabId, sessionId } as chrome.debugger.Debuggee))]);
  }
  try {
    await Promise.race([run(), new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); })]);
  } catch { /* A detached or frozen renderer must not prevent a close. */ }
  finally {
    stopped = true;
    clearTimeout(timer!);
    for (const target of targets) void sendDebuggerCommand(target, 'Runtime.releaseObjectGroup', { objectGroup }, 500).catch(() => {});
  }
  return removed;
}

export async function withUnload<T>(tabId: number, agent: boolean, action: () => Promise<T>): Promise<T> {
  if (!agent || !chrome.debugger) return action();
  const stop = expectUnload(tabId);
  try {
    // A prompt opened earlier, by the page's own navigation, blocks every other command: answer it first.
    if (getDialog(tabId)?.type === 'beforeunload') await handleDialog(tabId, true).catch(() => {});
    await disarmBeforeUnload(tabId);
    return await action();
  } finally { stop(); }
}
