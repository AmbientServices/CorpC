// Giving the event loop a turn in a long walk. A read answered from a cache resolves as a settled promise, and a chain of those never returns to the
// event loop: no keystroke handler runs, so the query a newer keystroke would abort runs to its end however stale it is (the model moves the same work
// off the UI thread; a page has one thread, so it takes turns instead). A walk that may be long awaits `yieldIfDue` per step and checks its signal after:
// within a time slice it costs a clock read, and past it the loop gets one turn — in which an input handler can abort the walk's signal.

/** How long a walk may hold the thread before it gives the event loop a turn. Short enough that typing does not stutter. */
export const SLICE_MS = 8;

const now = () => globalThis.performance?.now?.() ?? Date.now();
let sliceStart = now();

// One macrotask: the platform's own yield where there is one (it keeps the task's priority), else a message (not clamped as a nested timeout is),
// else Node's setImmediate, else a timeout.
function macrotask() {
  if (typeof globalThis.scheduler?.yield === 'function') return globalThis.scheduler.yield();
  if (typeof globalThis.MessageChannel === 'function' && typeof globalThis.document !== 'undefined') {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
      channel.port2.postMessage(null);
    });
  }
  if (typeof globalThis.setImmediate === 'function') return new Promise((resolve) => globalThis.setImmediate(resolve));
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Gives the event loop a turn when the current slice has run out; otherwise returns at once. The caller checks its signal after. */
export async function yieldIfDue() {
  if (now() - sliceStart < SLICE_MS) return;
  await macrotask();
  sliceStart = now();
}
