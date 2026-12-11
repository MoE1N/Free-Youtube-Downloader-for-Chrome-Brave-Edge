// Offscreen document: the long-lived engine.
//  * bridges decipher requests to the sandboxed iframe
//  * downloads stream parts in ranged chunks into the origin private file system (OPFS)
//  * merges / remuxes video and audio with Mediabunny (no re-encoding)
//  * hands a blob URL back to the service worker, which saves it with chrome.downloads

import { remuxFiles } from './mux.js';

const CHUNK_SIZE = 8 * 1024 * 1024;
const CONCURRENCY = 4;
const MAX_RETRIES = 5;
const JOBS_DIR = 'ytd-jobs';

// ---------------------------------------------------------------------------
// Sandbox bridge

const sandbox = document.createElement('iframe');
const sandboxReady = new Promise((resolve) => sandbox.addEventListener('load', () => resolve(), { once: true }));
sandbox.style.display = 'none';
sandbox.src = 'sandbox.html';
document.body.appendChild(sandbox);
const pendingEvals = new Map();
let evalSeq = 0;

window.addEventListener('message', (event) => {
  if (event.source !== sandbox.contentWindow) return;
  const { id, result, error } = event.data || {};
  const p = pendingEvals.get(id);
  if (!p) return;
  pendingEvals.delete(id);
  clearTimeout(p.timer);
  if (error) p.reject(new Error(error));
  else p.resolve(result);
});

async function sandboxEval(code) {
  await sandboxReady;
  const id = ++evalSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingEvals.delete(id);
      reject(new Error('Sandbox evaluation timed out'));
    }, 20000);
    pendingEvals.set(id, { resolve, reject, timer });
    sandbox.contentWindow.postMessage({ type: 'ytd:sandbox-eval', id, code }, '*');
  });
}

// ---------------------------------------------------------------------------
// Messaging

const jobs = new Map(); // id -> { controller, objectUrl }

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  switch (msg.type) {
    case 'eval':
      sandboxEval(msg.code)
        .then((result) => sendResponse({ result }))
        .catch((e) => sendResponse({ error: e.message }));
      return true;
    case 'start-job':
      runJob(msg.job);
      sendResponse({ ok: true });
      return false;
    case 'cancel-job':
      jobs.get(msg.id)?.controller.abort();
      sendResponse({ ok: true });
      return false;
    case 'cleanup-job':
      cleanupJob(msg.id).finally(() => sendResponse({ ok: true }));
      return true;
    case 'ping':
      sendResponse({ ok: true, active: jobs.size });
      return false;
  }
  return false;
});

function notify(type, payload) {
  chrome.runtime.sendMessage({ type, ...payload }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Jobs

async function jobsRoot() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(JOBS_DIR, { create: true });
}

// Leftovers from a previous browser session are never needed again.
(async () => {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(JOBS_DIR, { recursive: true });
  } catch {
    /* nothing to clean */
  }
})();

async function runJob(job) {
  const controller = new AbortController();
  const state = { controller, objectUrl: null };
  jobs.set(job.id, state);
  const { signal } = controller;

  const total = job.parts.reduce((s, p) => s + (p.size || 0), 0);
  let downloaded = 0;
  let lastReport = 0;
  let lastBytes = 0;
  let lastTime = performance.now();
  let speed = 0;

  const report = (phase, extra = {}, force = false) => {
    const now = performance.now();
    if (!force && now - lastReport < 400) return;
    if (now - lastTime > 900) {
      speed = ((downloaded - lastBytes) * 1000) / (now - lastTime);
      lastBytes = downloaded;
      lastTime = now;
    }
    lastReport = now;
    notify('ytd:job-progress', { id: job.id, phase, downloaded, total, speed, ...extra });
  };

  try {
    const root = await jobsRoot();
    const dir = await root.getDirectoryHandle(job.id, { create: true });
    report('downloading', {}, true);

    const files = await Promise.all(
      job.parts.map((part, i) =>
        downloadPart(part, i, dir, signal, (n) => {
          downloaded += n;
          report('downloading');
        })
      )
    );

    let resultFile;
    let ext;
    if (job.mode === 'raw') {
      resultFile = files[0];
      ext = job.rawExt;
    } else {
      report('merging', { progress: 0 }, true);
      try {
        let outHandle;
        const { ext: outExt } = await remuxFiles({
          files,
          parts: job.parts,
          container: job.container,
          tags: job.tags,
          signal,
          onProgress: (progress) => report('merging', { progress }),
          createWritable: async (e) => {
            outHandle = await dir.getFileHandle(`output.${e}`, { create: true });
            return outHandle.createWritable();
          },
        });
        resultFile = await outHandle.getFile();
        ext = outExt;
      } catch (e) {
        if (signal.aborted) throw e;
        if (files.length > 1) throw e;
        // A single stream can still be saved as-is when remuxing fails.
        console.warn('[YT-D] remux failed, saving original stream', e);
        resultFile = files[0];
        ext = job.rawExt;
      }
      // Free disk space early: parts are no longer needed.
      for (let i = 0; i < files.length; i++) {
        if (files[i] !== resultFile) await dir.removeEntry(`part${i}`).catch(() => {});
      }
    }

    state.objectUrl = URL.createObjectURL(resultFile);
    report('saving', {}, true);
    notify('ytd:job-ready', { id: job.id, url: state.objectUrl, ext, size: resultFile.size });
  } catch (e) {
    const cancelled = signal.aborted;
    notify('ytd:job-failed', { id: job.id, error: cancelled ? 'Cancelled' : e.message || String(e), cancelled });
    await cleanupJob(job.id);
  }
}

async function cleanupJob(id) {
  const state = jobs.get(id);
  if (state?.objectUrl) URL.revokeObjectURL(state.objectUrl);
  jobs.delete(id);
  try {
    const root = await jobsRoot();
    await root.removeEntry(id, { recursive: true });
  } catch {
    /* already gone */
  }
}

// ---------------------------------------------------------------------------
// Downloading

async function downloadPart(part, index, dir, signal, onBytes) {
  const handle = await dir.getFileHandle(`part${index}`, { create: true });
  const writable = await handle.createWritable();
  try {
    if (part.size > 0 && part.exactSize) {
      await downloadKnownSize(part, writable, signal, onBytes);
    } else {
      await downloadUnknownSize(part, writable, signal, onBytes);
    }
    await writable.close();
  } catch (e) {
    await writable.abort().catch(() => {});
    throw e;
  }
  return handle.getFile();
}

async function downloadKnownSize(part, writable, signal, onBytes) {
  const ranges = [];
  for (let start = 0; start < part.size; start += CHUNK_SIZE) {
    ranges.push([start, Math.min(start + CHUNK_SIZE, part.size) - 1]);
  }
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const [start, end] = ranges[next++];
      const data = await fetchRange(part.url, start, end, signal, onBytes);
      if (data.byteLength !== end - start + 1) {
        throw new Error(`Short read at ${start}: got ${data.byteLength} of ${end - start + 1} bytes`);
      }
      await writable.write({ type: 'write', position: start, data });
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ranges.length) }, worker));
}

async function downloadUnknownSize(part, writable, signal, onBytes) {
  let position = 0;
  for (;;) {
    const data = await fetchRange(part.url, position, position + CHUNK_SIZE - 1, signal, onBytes);
    if (data.byteLength) await writable.write({ type: 'write', position, data });
    position += data.byteLength;
    if (data.byteLength < CHUNK_SIZE) break;
  }
  if (!position) throw new Error('The stream was empty');
}

async function fetchRange(baseUrl, start, end, signal, onBytes) {
  let attempt = 0;
  for (;;) {
    let received = 0;
    try {
      const url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}range=${start}-${end}`;
      // Abort a chunk that stalls (no bytes for 20 s), then retry it.
      const stall = new AbortController();
      let stallTimer = setTimeout(() => stall.abort(), 20000);
      const onAbort = () => stall.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      const res = await fetch(url, { signal: stall.signal, cache: 'no-store', credentials: 'omit' });
      if (res.status === 403 || res.status === 410) {
        const err = new Error(`Stream URL refused (HTTP ${res.status}). It may have expired; reopen the popup and retry.`);
        err.fatal = true;
        throw err;
      }
      if (res.status === 416) return new Uint8Array(0);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => stall.abort(), 20000);
        chunks.push(value);
        received += value.byteLength;
        onBytes(value.byteLength);
      }
      clearTimeout(stallTimer);
      signal.removeEventListener('abort', onAbort);
      const out = new Uint8Array(received);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    } catch (e) {
      if (received) onBytes(-received);
      if (signal.aborted || e.fatal || ++attempt > MAX_RETRIES) throw e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
}

