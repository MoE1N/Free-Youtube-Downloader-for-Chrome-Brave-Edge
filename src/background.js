// Service worker: routes messages, owns the offscreen engine and saves finished files.

const OFFSCREEN_URL = 'offscreen.html';
const ACTIVE = new Set(['queued', 'downloading', 'merging', 'saving']);

// ---------------------------------------------------------------------------
// Offscreen document

let creating = null;

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (contexts.length) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ['BLOBS', 'IFRAME_SCRIPTING'],
        justification: 'Download stream chunks, merge video and audio, and evaluate the signature decipher in a sandbox.',
      })
      .catch((e) => {
        if (!/single offscreen/i.test(e.message)) throw e;
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
}

async function toOffscreen(message) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: 'offscreen', ...message });
}

// ---------------------------------------------------------------------------
// Job store (chrome.storage.session survives service worker restarts)

let jobsCache = null;
let writeTimer = null;

async function loadJobs() {
  if (!jobsCache) jobsCache = (await chrome.storage.session.get('jobs')).jobs || {};
  return jobsCache;
}

async function updateJob(id, patch, immediate = false) {
  const jobs = await loadJobs();
  if (!jobs[id] && !patch.id) return;
  jobs[id] = { ...(jobs[id] || {}), ...patch, updatedAt: Date.now() };
  if (immediate) return flush();
  if (!writeTimer) writeTimer = setTimeout(flush, 300);
}

async function flush() {
  clearTimeout(writeTimer);
  writeTimer = null;
  await chrome.storage.session.set({ jobs: jobsCache });
  updateBadge();
}

function updateBadge() {
  const active = Object.values(jobsCache || {}).filter((j) => ACTIVE.has(j.status)).length;
  chrome.action.setBadgeBackgroundColor({ color: '#c00' });
  chrome.action.setBadgeText({ text: active ? String(active) : '' });
}

// ---------------------------------------------------------------------------
// Messages

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;
  const handler = handlers[msg.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then((res) => sendResponse(res ?? { ok: true }))
    .catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
  return true;
});

const handlers = {
  // From the extractor content script.
  'ytd:eval': async (msg) => toOffscreen({ type: 'eval', code: msg.code }),

  'ytd:probe': async ({ url, range }) => {
    try {
      // googlevideo sometimes stalls instead of refusing, so give up after a few seconds.
      const res = await fetch(`${url}&range=${range || '0-1023'}`, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(6000) });
      const body = await res.arrayBuffer();
      return { ok: res.ok && body.byteLength > 0, status: res.status };
    } catch (e) {
      return { ok: false, status: 0, error: e.message };
    }
  },

  'ytd:capture-caption-url': async ({ videoId }, sender) => {
    const timeout = new Promise((r) => setTimeout(() => r([{ result: { error: 'Timed out waiting for the player.' } }]), 9000));
    const [res] = await Promise.race([timeout, chrome.scripting.executeScript({
      target: { tabId: sender.tab.id },
      world: 'MAIN',
      func: captureCaptionUrl,
      args: [videoId],
    })]);
    return res?.result || { error: 'Could not reach the page player.' };
  },

  // From the popup.
  'ytd:start': async ({ job }) => {
    const id = crypto.randomUUID();
    await updateJob(
      id,
      {
        id,
        title: job.label,
        key: job.key || null,
        videoId: job.videoId || null,
        filenameBase: job.filenameBase,
        status: 'queued',
        downloaded: 0,
        total: job.parts.reduce((s, p) => s + (p.size || 0), 0),
        createdAt: Date.now(),
        saveAs: !!job.saveAs,
      },
      true
    );
    await toOffscreen({ type: 'start-job', job: { ...job, id } });
    return { ok: true, id };
  },

  'ytd:cancel': async ({ id }) => {
    const jobs = await loadJobs();
    const job = jobs[id];
    if (!job) return;
    if (job.downloadId) chrome.downloads.cancel(job.downloadId).catch(() => {});
    await toOffscreen({ type: 'cancel-job', id }).catch(() => {});
    await updateJob(id, { status: 'cancelled' }, true);
  },

  'ytd:show': async ({ id }) => {
    const job = (await loadJobs())[id];
    if (job?.downloadId) chrome.downloads.show(job.downloadId);
    else chrome.downloads.showDefaultFolder();
  },

  'ytd:dismiss': async ({ id }) => {
    const jobs = await loadJobs();
    if (jobs[id] && !ACTIVE.has(jobs[id].status)) {
      delete jobs[id];
      await flush();
    }
  },

  'ytd:clear-finished': async () => {
    const jobs = await loadJobs();
    for (const [id, j] of Object.entries(jobs)) if (!ACTIVE.has(j.status)) delete jobs[id];
    await flush();
  },

  'ytd:save-text': async ({ text, filename, mime, saveAs }) => {
    const url = `data:${mime || 'text/plain'};charset=utf-8,${encodeURIComponent(text)}`;
    const downloadId = await chrome.downloads.download({ url, filename, saveAs: !!saveAs, conflictAction: 'uniquify' });
    return { ok: true, downloadId };
  },

  'ytd:save-url': async ({ url, filename, saveAs }) => {
    const downloadId = await chrome.downloads.download({ url, filename, saveAs: !!saveAs, conflictAction: 'uniquify' });
    return { ok: true, downloadId };
  },

  // From the offscreen engine.
  'ytd:job-progress': async ({ id, phase, downloaded, total, speed, progress }) => {
    const jobs = await loadJobs();
    if (!jobs[id] || !ACTIVE.has(jobs[id].status)) return;
    await updateJob(id, { status: phase, downloaded, total: total || jobs[id].total, speed, mergeProgress: progress });
  },

  'ytd:job-ready': async ({ id, url, ext, size }) => {
    const jobs = await loadJobs();
    const job = jobs[id];
    if (!job || job.status === 'cancelled') {
      await toOffscreen({ type: 'cleanup-job', id });
      return;
    }
    try {
      const downloadId = await chrome.downloads.download({
        url,
        filename: `${job.filenameBase}.${ext}`,
        saveAs: job.saveAs,
        conflictAction: 'uniquify',
      });
      await updateJob(id, { status: 'saving', downloadId, size }, true);
    } catch (e) {
      await updateJob(id, { status: 'failed', error: `Saving failed: ${e.message}` }, true);
      await toOffscreen({ type: 'cleanup-job', id });
    }
  },

  'ytd:job-failed': async ({ id, error, cancelled }) => {
    await updateJob(id, { status: cancelled ? 'cancelled' : 'failed', error }, true);
  },
};

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state || (delta.state.current !== 'complete' && delta.state.current !== 'interrupted')) return;
  const jobs = await loadJobs();
  const job = Object.values(jobs).find((j) => j.downloadId === delta.id);
  if (!job) return;
  const done = delta.state.current === 'complete';
  await updateJob(job.id, done ? { status: 'done' } : { status: 'failed', error: 'Saving was interrupted or cancelled' }, true);
  await toOffscreen({ type: 'cleanup-job', id: job.id }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => chrome.storage.session.set({ jobs: {} }));

// Runs in the page's main world. Finds (or triggers) the player's own caption request,
// whose URL carries the video-bound PO token that stream and caption URLs need.
async function captureCaptionUrl(videoId) {
  const find = () =>
    performance
      .getEntriesByType('resource')
      .map((e) => e.name)
      .filter((n) => n.includes('/api/timedtext') && n.includes('pot=') && n.includes(`v=${videoId}`))
      .pop();
  let url = find();
  if (url) return { url };

  const player = document.getElementById('movie_player');
  if (!player || typeof player.getPlayerResponse !== 'function') {
    return { error: 'Open the video page (not a mini player) so the player can be used.' };
  }
  const response = player.getPlayerResponse();
  if (response?.videoDetails?.videoId && response.videoDetails.videoId !== videoId) {
    return { error: 'The page is showing a different video.' };
  }
  const tracks = response?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  if (!tracks.length) return { error: 'This video has no captions to borrow a PO token from.' };

  // Loading the captions module and picking a track makes the player fetch captions even
  // before playback starts. Restore the previous caption state afterwards.
  const wasOn = typeof player.isSubtitlesOn === 'function' ? player.isSubtitlesOn() : false;
  try {
    if (!wasOn) {
      player.loadModule?.('captions');
      player.setOption?.('captions', 'track', { languageCode: tracks[0].languageCode });
    } else {
      player.toggleSubtitles?.();
      player.toggleSubtitles?.();
    }
  } catch {
    /* fall through to the wait */
  }
  for (let i = 0; i < 40 && !url; i++) {
    await new Promise((r) => setTimeout(r, 150));
    url = find();
  }
  if (!wasOn) {
    try {
      player.unloadModule?.('captions');
    } catch {
      /* ignore */
    }
  }
  return url ? { url } : { error: 'The player did not request captions. Start playback and try again.' };
}

