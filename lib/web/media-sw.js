/**
 * <pitch>
 * THE MEDIA SERVICE WORKER: lets a <video>, an <audio> or an <img> on the explorer's page stream and SEEK a file of a store read over HTTP, where no
 * one object holds the file (the database's file system keeps it as chunks: src/store/filesystem.js). The element asks a URL of the page's own
 * origin with an HTTP Range, and this worker answers it from the chunks the range covers, which the page reads. Nothing is loaded whole.
 * </pitch>
 * <pledge>
 * Answers only GETs below its scope at `wfdbx-media/{token}/{name}`; everything else goes to the network untouched. A request is answered by the
 * window (the page) that holds the token — the one that made the request first, else any window of this origin it controls, at most MAX_WINDOWS asked
 * — with what it says: 206 with exactly the asked window (`Content-Range`, `Accept-Ranges: bytes`), 200 with the whole file when no range was asked,
 * 416 for a range past the end, 404 when no window holds the token, 504 when the window does not answer in ANSWER_TIMEOUT_MS. Every answer carries
 * `X-Content-Type-Options: nosniff` and a sandboxing CSP, and the type the page gives (never one that would run as a page: the page holds it to that,
 * src/store/filesystem.js safeMediaType). The body is pulled a piece at a time; cancelling it (the element seeks away) tells the page to stop reading.
 * </pledge>
 * <plan>
 * A classic script with no imports, so it can be registered from the page's own origin as one file (SPEC "Where code and data come from"); it sits
 * at the page's level (`./media-sw.js` beside index.html) because a worker controls only the pages within its scope. The conversation per request is
 * one MessageChannel to the page: the worker sends `{ type: 'wfdbx-media', token, range }` with a port; the page answers on it `{ head: { status,
 * headers } }`, then each `{ type: 'pull' }` with `{ bytes }` (transferred) or `{ done: true }` or `{ error }`; `{ type: 'cancel' }` ends it. It holds
 * nothing between requests (a worker may be stopped whenever it is idle). Installed and claimed at once, so the page that registers it is controlled
 * without a reload.
 * </plan>
 * <pin>The path segment `wfdbx-media` and the message shapes are the contract with src/web/core/media.js, which ships beside it.</pin>
 */

const MEDIA_SEGMENT = 'wfdbx-media/';
/** How long a window has to answer a request's head, or a pull. */
const ANSWER_TIMEOUT_MS = 30_000;
/** Windows asked for a token the requesting one does not hold (a picture opened in a new tab is its own window). */
const MAX_WINDOWS = 16;

self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname + MEDIA_SEGMENT)) return;
  const token = url.pathname.slice((scope.pathname + MEDIA_SEGMENT).length).split('/')[0];
  event.respondWith(serve(event, token, request.headers.get('Range')));
});

async function serve(event, token, range) {
  const tried = new Set();
  const candidates = [];
  if (event.clientId) candidates.push(await self.clients.get(event.clientId));
  for (const c of await self.clients.matchAll({ type: 'window' })) candidates.push(c);
  for (const client of candidates) {
    if (!client || tried.has(client.id) || tried.size >= MAX_WINDOWS) continue;
    tried.add(client.id);
    const answer = await ask(client, token, range);
    if (answer) return answer;
  }
  return failure(404, 'no window of this explorer holds that file any longer');
}

// One window asked: null when it does not hold the token, else the Response it describes.
async function ask(client, token, range) {
  const channel = new MessageChannel();
  const port = channel.port1;
  const queue = [];
  let waiting = null;
  port.onmessage = (e) => { if (waiting) { const w = waiting; waiting = null; w(e.data); } else queue.push(e.data); };
  const next = () => new Promise((resolve) => {
    if (queue.length) { resolve(queue.shift()); return; }
    const timer = setTimeout(() => { waiting = null; resolve({ timeout: true }); }, ANSWER_TIMEOUT_MS);
    waiting = (data) => { clearTimeout(timer); resolve(data); };
  });
  client.postMessage({ type: 'wfdbx-media', token, range }, [channel.port2]);
  const first = await next();
  if (first.timeout) { port.close(); return failure(504, 'the explorer window did not answer'); }
  if (first.unknown) { port.close(); return null; }
  const head = first.head ?? { status: 500, headers: {} };
  const headers = new Headers(head.headers ?? {});
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "sandbox; default-src 'none'; img-src data:; media-src 'self'; style-src 'unsafe-inline'");
  if (head.status !== 200 && head.status !== 206) { port.close(); return new Response(null, { status: head.status, headers }); }
  const body = new ReadableStream({
    async pull(controller) {
      port.postMessage({ type: 'pull' });
      const piece = await next();
      if (piece.timeout || piece.error) { port.close(); controller.error(new Error(piece.error ?? 'the explorer window stopped answering')); return; }
      if (piece.done) { port.close(); controller.close(); return; }
      controller.enqueue(new Uint8Array(piece.bytes));
    },
    cancel() { port.postMessage({ type: 'cancel' }); port.close(); },
  });
  return new Response(body, { status: head.status, headers });
}

function failure(status, text) {
  return new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });
}
