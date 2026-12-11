import {
  getSettings,
  saveSettings,
  parseVideoId,
  buildFilenameBase,
  formatBytes,
  formatDuration,
  codecFamily,
  DEFAULT_SETTINGS,
} from './shared.js';

const $ = (id) => document.getElementById(id);
const CACHE_TTL = 20 * 60 * 1000;
const ACTIVE = new Set(['queued', 'downloading', 'merging', 'saving']);

const state = {
  tab: null,
  videoId: null,
  info: null,
  settings: null,
  pageCfg: null,
  jobs: {},
  // Row slots that show a job's state, keyed by job key (one key can have several slots,
  // for example the hero button and its row).
  slots: new Map(),
  // Keys clicked but not yet confirmed by the service worker.
  pending: new Set(),
  // Selected codec variant per quality group.
  codecChoice: {},
};

// ---------------------------------------------------------------------------
// DOM helpers (no innerHTML: titles and descriptions are untrusted text)

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const SVG = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs) {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}

const icon = () => el('span', { class: 'ico', 'aria-hidden': 'true' });

function setStatus(text, kind = 'loading') {
  const s = $('status');
  s.hidden = !text;
  s.className = `status ${kind}`;
  $('statusText').textContent = text || '';
}

let toastTimer;
function toast(text, isError = false) {
  const t = $('toast');
  t.textContent = text;
  t.classList.toggle('err', isError);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), isError ? 4500 : 2200);
}

function send(message) {
  return chrome.runtime.sendMessage(message);
}

// ---------------------------------------------------------------------------
// Boot

init().catch((e) => setStatus(e.message || String(e), 'error'));

async function init() {
  state.settings = await getSettings();
  bindStaticUi();
  onJobs((await chrome.storage.session.get('jobs')).jobs || {});
  chrome.storage.session.onChanged.addListener((changes) => {
    if (changes.jobs) onJobs(changes.jobs.newValue || {});
  });

  // popup.html?tab=<id> opens the UI in a normal tab against another tab (handy for debugging).
  const forcedTab = Number(new URLSearchParams(location.search).get('tab'));
  if (forcedTab) {
    document.body.classList.add('in-tab');
    state.tab = await chrome.tabs.get(forcedTab);
  } else {
    [state.tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  }
  state.videoId = state.tab?.url ? parseVideoId(state.tab.url) : null;
  if (!state.videoId) {
    setStatus('Open a YouTube video (watch page, Shorts or youtu.be link), then click the extension again.', 'idle');
    return;
  }
  if (!/^https:\/\/(www|m|music)\.youtube\.com\//.test(state.tab.url)) {
    setStatus('Open this video on youtube.com, then click the extension again.', 'idle');
    return;
  }
  await load(false);
}

async function load(force, forceClient) {
  setStatus('Finding every available quality...');
  $('content').hidden = true;
  $('refresh').classList.add('spin');
  try {
    const cacheKey = `info4:${state.videoId}:${state.settings.useAccount}:${forceClient || ''}`;
    if (!force) {
      const cached = (await chrome.storage.session.get(cacheKey))[cacheKey];
      if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) {
        state.info = cached;
        render();
        return;
      }
    }

    const tabId = state.tab.id;
    const [cfgResult] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: readPageConfig,
      args: [state.videoId],
    });
    state.pageCfg = cfgResult?.result || {};

    await chrome.scripting.executeScript({ target: { tabId }, files: ['extractor.js'] });
    const res = await chrome.tabs.sendMessage(tabId, {
      type: 'ytd:analyze',
      videoId: state.videoId,
      cfg: state.pageCfg,
      clients: state.settings.clients,
      useAccount: state.settings.useAccount,
      pageCaptions: state.pageCfg.captions,
      forceClient,
    });
    if (!res?.ok) throw new Error(res?.error || 'The page did not respond. Reload the YouTube tab and try again.');
    state.info = res.info;
    await chrome.storage.session.set({ [cacheKey]: res.info });
    render();
  } finally {
    $('refresh').classList.remove('spin');
  }
}

// Runs in the page (main world) to read the live player configuration.
function readPageConfig(videoId) {
  const get = (k) => {
    try {
      return window.ytcfg && window.ytcfg.get(k);
    } catch {
      return undefined;
    }
  };
  const text = (t) => (t && (t.simpleText || (t.runs || []).map((r) => r.text).join(''))) || '';
  const playerJs = get('PLAYER_JS_URL') || '';
  const m = playerJs.match(/\/s\/player\/([\w-]+)\//);
  let captions = null;
  try {
    const player = document.getElementById('movie_player');
    const pr = (player && player.getPlayerResponse && player.getPlayerResponse()) || window.ytInitialPlayerResponse;
    if (pr && pr.videoDetails && pr.videoDetails.videoId === videoId) {
      const r = pr.captions && pr.captions.playerCaptionsTracklistRenderer;
      if (r) {
        captions = {
          tracks: (r.captionTracks || []).map((t) => ({
            baseUrl: t.baseUrl,
            languageCode: t.languageCode,
            name: text(t.name) || t.languageCode,
            kind: t.kind || '',
            vssId: t.vssId,
            isTranslatable: !!t.isTranslatable,
          })),
          translationLanguages: (r.translationLanguages || []).map((l) => ({
            code: l.languageCode,
            name: text(l.languageName) || l.languageCode,
          })),
        };
      }
    }
  } catch {
    /* page player not ready */
  }
  return {
    playerId: m ? m[1] : null,
    visitorData: get('VISITOR_DATA') || null,
    sessionIndex: get('SESSION_INDEX') || 0,
    delegatedSessionId: get('DELEGATED_SESSION_ID') || null,
    hl: get('HL') || 'en',
    gl: get('GL') || null,
    loggedIn: !!get('LOGGED_IN'),
    captions,
  };
}

// ---------------------------------------------------------------------------
// Format helpers

const videoFormats = () => state.info.formats.filter((f) => f.hasVideo);

// Audio-only streams, or (when those are refused) the combined streams, whose audio track
// is extracted during the merge.
function audioFormats() {
  const separate = state.info.formats.filter((f) => f.hasAudio && !f.hasVideo);
  if (separate.length) return separate;
  return state.info.formats.filter((f) => f.hasAudio && f.hasVideo).map((f) => ({ ...f, fromMuxed: true }));
}

function audioCodec(f) {
  const c = f.codecs.split(',').map((x) => x.trim()).find((x) => /^(mp4a|opus|vorbis|ec-3|ac-3)/.test(x)) || f.codecs;
  return codecFamily(c);
}

function audioLabel(f) {
  if (f.fromMuxed) return `${audioCodec(f)} from ${f.qualityLabel || 'combined'} stream`;
  return `${audioCodec(f)} ${Math.round(f.bitrate / 1000)}k`;
}

const audioTrackKey = (f) => (f.audioTrack ? f.audioTrack.id : 'default');

function pickAudio(video) {
  const trackKey = $('audioLang').value || null;
  let pool = audioFormats();
  if (!pool.length) return null;
  const inTrack = pool.filter((a) => !trackKey || audioTrackKey(a) === trackKey);
  if (inTrack.length) pool = inTrack;
  const nonDrc = pool.filter((a) => !a.isDrc);
  if (nonDrc.length) pool = nonDrc;
  const wantAac = video.container === 'mp4' && state.settings.container !== 'webm';
  const sameFamily = pool.filter((a) => (wantAac ? a.codecs.includes('mp4a') : a.codecs.includes('opus')));
  if (sameFamily.length) pool = sameFamily;
  return [...pool].sort((a, b) => b.bitrate - a.bitrate)[0];
}

function bestAudio() {
  const pool = audioFormats().filter((a) => !a.isDrc);
  const trackKey = $('audioLang').value || null;
  const inTrack = pool.filter((a) => !trackKey || audioTrackKey(a) === trackKey);
  const list = inTrack.length ? inTrack : pool.length ? pool : audioFormats();
  // Prefer AAC (M4A plays everywhere) unless smaller files were asked for.
  const efficient = state.settings.codecPref === 'efficient';
  return [...list].sort(
    (a, b) =>
      (efficient ? 0 : b.codecs.includes('mp4a') - a.codecs.includes('mp4a')) || b.isOriginal - a.isOriginal || b.bitrate - a.bitrate
  )[0];
}

const heightLabel = (f) => (f.height ? `${Math.min(f.width || f.height, f.height)}p` : f.qualityLabel || `itag ${f.itag}`);

function codecRank(f) {
  const fam = codecFamily(f.codecs);
  const order =
    state.settings.codecPref === 'efficient' ? { AV1: 4, VP9: 3, 'H.265': 2, 'H.264': 1 } : { 'H.264': 4, VP9: 3, AV1: 2, 'H.265': 1 };
  return order[fam] || 0;
}

/** Quality groups: one per resolution, frame rate and HDR, each with its codec variants. */
function videoGroups() {
  const videoOnly = $('videoOnly').checked;
  let formats = videoFormats();
  if (videoOnly) formats = formats.filter((f) => !f.hasAudio);
  const groups = new Map();
  for (const f of formats) {
    const fps = f.fps > 30 ? Math.round(f.fps) : 0;
    const key = `${f.height || 0}|${fps}|${f.hdr ? 1 : 0}|${f.hasAudio ? 'm' : 'v'}`;
    if (!groups.has(key)) groups.set(key, { key, height: f.height || 0, fps, hdr: !!f.hdr, muxed: f.hasAudio, variants: [] });
    groups.get(key).variants.push(f);
  }
  for (const g of groups.values()) g.variants.sort((a, b) => codecRank(b) - codecRank(a) || b.bitrate - a.bitrate);
  return [...groups.values()].sort((a, b) => b.height - a.height || b.fps - a.fps || b.hdr - a.hdr || a.muxed - b.muxed);
}

function chosenVariant(group) {
  const itag = state.codecChoice[group.key];
  return group.variants.find((v) => v.itag === itag) || group.variants[0];
}

function videoPlan(video) {
  const audio = video.hasAudio || $('videoOnly').checked ? null : pickAudio(video);
  const size = (video.size || 0) + (audio?.size || 0);
  const exact = video.exactSize && (!audio || audio.exactSize);
  return { video, audio, size, exact, key: `${state.info.videoId}|v|${video.itag}|${audio?.itag || ''}|${audio ? audioTrackKey(audio) : ''}` };
}

const sizeText = (size, exact) => (size ? `${exact ? '' : '~'}${formatBytes(size)}` : '');

function outputExt(video, audio) {
  const c = state.settings.container;
  if (c !== 'auto') return c;
  const fams = [codecFamily(video.codecs), audio ? audioCodec(audio) : null].filter(Boolean);
  if (video.hasAudio) return video.container;
  return fams.every((f) => /VP9|AV1|Opus|VP8|Vorbis/i.test(f)) ? 'webm' : 'mp4';
}

// ---------------------------------------------------------------------------
// Rendering

function render() {
  const info = state.info;
  setStatus('');
  $('content').hidden = false;

  const thumb = [...(info.thumbnails || [])].sort((a, b) => (b.width || 0) - (a.width || 0))[0];
  $('thumb').src = thumb ? thumb.url : `https://i.ytimg.com/vi/${info.videoId}/mqdefault.jpg`;
  $('duration').textContent = info.duration ? formatDuration(info.duration) : '';
  $('title').textContent = info.title;
  $('title').title = info.title;
  $('sub').textContent = [info.author, info.uploadDate?.slice(0, 10)].filter(Boolean).join(' · ');

  const chip = (cls, text, title) => el('span', { class: `chip ${cls}`, title }, text);
  $('badges').replaceChildren(
    ...[
    info.isFamilySafe === false ? chip('', 'age-restricted') : null,
    info.isUnlisted ? chip('', 'unlisted') : null,
    info.client ? chip('', info.client, 'YouTube clients the streams come from') : null,
    info.client && !info.poToken ? chip('warn', 'no PO token', 'Without it, separate streams stop after about a minute') : null,
    ].filter(Boolean)
  );

  const account = $('account');
  account.hidden = false;
  account.textContent = info.loggedIn ? (info.usedAccount ? 'Signed in' : 'Signed in (guest mode)') : 'Guest';
  account.className = `chip ${info.loggedIn && info.usedAccount ? 'ok' : ''}`;
  account.title = info.loggedIn ? 'Requests use your YouTube session' : 'Not signed in (or account use disabled in settings)';

  const notes = [info.error, info.notice].filter(Boolean);
  $('notice').hidden = !notes.length;
  $('notice').textContent = notes.join('\n');

  state.slots.clear();
  renderAudioLangs();
  renderHero();
  renderVideoList();
  renderAudioList();
  renderSubs();
  updateTabCounts();
}

function updateTabCounts() {
  const counts = { video: videoGroups().length, audio: audioFormats().length, subs: state.info.captions?.length || 0 };
  document.querySelectorAll('.tabs button').forEach((b) => {
    const n = counts[b.dataset.tab];
    b.querySelector('.count')?.remove();
    if (n != null) b.append(el('span', { class: 'count' }, n));
  });
}

function renderAudioLangs() {
  const tracks = new Map();
  for (const a of audioFormats()) if (!tracks.has(audioTrackKey(a))) tracks.set(audioTrackKey(a), a);
  const sel = $('audioLang');
  $('audioLangWrap').hidden = tracks.size < 2;
  const previous = sel.value;
  sel.replaceChildren(
    ...[...tracks.entries()]
      .sort(([, a], [, b]) => b.isOriginal - a.isOriginal || (b.audioTrack?.isDefault || 0) - (a.audioTrack?.isDefault || 0))
      .map(([key, f]) => el('option', { value: key }, (f.audioTrack?.name || 'Default') + (f.isOriginal ? ' (original)' : f.isDubbed ? ' (dubbed)' : '')))
  );
  if ([...sel.options].some((o) => o.value === previous)) sel.value = previous;
}

function renderHero() {
  const hero = $('hero');
  const groups = videoFormats().length ? videoGroups() : [];
  const best = groups.find((g) => !g.muxed && !g.hdr) || groups.find((g) => !g.muxed) || groups[0];
  const audio = bestAudio();
  const buttons = [];
  if (best) {
    const plan = videoPlan(chosenVariant(best));
    const q = `${heightLabel(plan.video)}${best.fps ? best.fps : ''}`;
    buttons.push(
      heroButton('main', plan.key, `Best quality · ${q}`, [outputExt(plan.video, plan.audio).toUpperCase(), sizeText(plan.size, plan.exact)], () =>
        startVideo(plan)
      )
    );
  }
  if (audio) {
    const key = audioKey(audio);
    const ext = audio.codecs.includes('mp4a') ? 'M4A' : 'WebM';
    buttons.push(heroButton('alt', key, 'Audio only', [ext, sizeText(audio.size, audio.exactSize)], () => startAudio(audio)));
  }
  hero.hidden = !buttons.length;
  hero.replaceChildren(...buttons);
}

function heroButton(kind, key, title, details, start) {
  const sub = el('span', {}, details.filter(Boolean).join(' · '));
  const btn = el('button', { class: `heroBtn ${kind}` }, icon(), el('span', { class: 'txt' }, el('b', {}, title), sub), el('span', { class: 'fill' }));
  const idle = sub.textContent;
  btn.addEventListener('click', () => {
    const job = jobFor(key);
    if (job && ACTIVE.has(job.status)) return send({ type: 'ytd:cancel', id: job.id });
    if (job?.status === 'done') return send({ type: 'ytd:show', id: job.id });
    if (job?.status === 'failed') return retry(job, start);
    start();
  });
  addSlot(key, (job, pending) => {
    btn.className = `heroBtn ${kind}`;
    const fill = btn.querySelector('.fill');
    if (pending || (job && ACTIVE.has(job.status))) {
      btn.classList.add('state-busy');
      const p = progressOf(job);
      fill.style.width = `${(p.pct ?? 0) * 100}%`;
      sub.textContent = p.text;
      btn.title = 'Cancel download';
    } else if (job?.status === 'done') {
      btn.classList.add('state-done');
      fill.style.width = '0';
      sub.textContent = 'Saved · Show in folder';
      btn.title = 'Show in folder';
    } else if (job?.status === 'failed') {
      btn.classList.add('state-failed');
      fill.style.width = '0';
      sub.textContent = 'Failed · Retry';
      btn.title = friendlyError(job.error);
    } else {
      fill.style.width = '0';
      sub.textContent = idle;
      btn.title = '';
    }
  });
  return btn;
}

function renderVideoList() {
  const list = $('videoList');
  const groups = videoGroups();
  if (!groups.length) {
    list.replaceChildren(el('li', { class: 'empty' }, 'No video streams available.'));
    return;
  }
  list.replaceChildren(...groups.map(videoRow));
}

function videoRow(group) {
  const li = el('li', { class: 'row' });
  const draw = () => {
    for (const [k, slots] of state.slots) state.slots.set(k, slots.filter((s) => s.owner !== li));
    const plan = videoPlan(chosenVariant(group));
    const { video, audio } = plan;
    const codecs =
      group.variants.length > 1
        ? el(
            'span',
            { class: 'codecs', role: 'group', 'aria-label': 'Codec' },
            group.variants.map((v) =>
              el(
                'button',
                {
                  class: v === video ? 'on' : '',
                  title: `${codecFamily(v.codecs)} · ${sizeText(v.size, v.exactSize) || 'size unknown'}`,
                  onclick: () => {
                    state.codecChoice[group.key] = v.itag;
                    draw();
                  },
                },
                codecFamily(v.codecs)
              )
            )
          )
        : el('span', { class: 'tag' }, codecFamily(video.codecs));
    const detail = [
      group.muxed ? 'Single file with audio' : audio ? `+ ${audioLabel(audio)} audio` : 'No audio',
      outputExt(video, audio).toUpperCase(),
      sizeText(plan.size, plan.exact),
    ]
      .filter(Boolean)
      .join(' · ');
    const sub = el('span', { class: 'rowSub' }, detail);
    const act = el('div', { class: 'act' });
    li.replaceChildren(
      el(
        'div',
        { class: 'rowMain' },
        el(
          'div',
          { class: 'rowTop' },
          el('b', {}, heightLabel(video)),
          group.fps ? el('span', { class: 'fps' }, group.fps) : null,
          group.hdr ? el('span', { class: 'tag hdr' }, 'HDR') : null,
          codecs
        ),
        sub
      ),
      act
    );
    bindAction(li, act, sub, detail, plan.key, () => startVideo(plan));
  };
  draw();
  return li;
}

function audioKey(a) {
  return `${state.info.videoId}|a|${a.itag}|${audioTrackKey(a)}`;
}

function renderAudioList() {
  const list = $('audioList');
  const formats = audioFormats().sort(
    (a, b) => b.isOriginal - a.isOriginal || audioTrackKey(a).localeCompare(audioTrackKey(b)) || b.bitrate - a.bitrate
  );
  if (!formats.length) {
    list.replaceChildren(el('li', { class: 'empty' }, 'No audio streams available.'));
    return;
  }
  list.replaceChildren(
    ...formats.map((f) => {
      const ext = f.fromMuxed ? 'M4A' : f.codecs.includes('mp4a') ? 'M4A' : 'WebM';
      const detail = [f.audioTrack?.name, ext, sizeText(f.size, f.exactSize)].filter(Boolean).join(' · ');
      const sub = el('span', { class: 'rowSub' }, detail);
      const act = el('div', { class: 'act' });
      const li = el(
        'li',
        { class: 'row' },
        el(
          'div',
          { class: 'rowMain' },
          el(
            'div',
            { class: 'rowTop' },
            el('b', {}, f.fromMuxed ? audioLabel(f) : `${audioCodec(f)} ${Math.round(f.bitrate / 1000)} kbps`),
            f.isOriginal && state.info.formats.some((x) => x.isDubbed) ? el('span', { class: 'tag' }, 'original') : null,
            f.isDrc ? el('span', { class: 'tag' }, 'stable volume') : null,
            f.channels > 2 ? el('span', { class: 'tag' }, `${f.channels}ch`) : null
          ),
          sub
        ),
        act
      );
      bindAction(li, act, sub, detail, audioKey(f), () => startAudio(f));
      return li;
    })
  );
}

function renderSubs() {
  const { captions = [], translationLanguages = [] } = state.info;
  $('subsEmpty').hidden = captions.length > 0;
  $('subsForm').hidden = captions.length === 0;
  $('subTrack').replaceChildren(
    ...captions.map((t, i) => el('option', { value: String(i) }, t.name + (t.kind === 'asr' && !/auto/i.test(t.name) ? ' (auto)' : '')))
  );
  $('subTlang').replaceChildren(el('option', { value: '' }, 'No translation'), ...translationLanguages.map((l) => el('option', { value: l.code }, l.name)));
  $('subFormat').value = state.settings.subtitleFormat;
  $('subTrack').onchange = () => {
    const t = captions[Number($('subTrack').value)];
    $('subTlang').disabled = !t?.isTranslatable;
  };
  $('subTrack').onchange();
}

// ---------------------------------------------------------------------------
// Inline job state

function jobFor(key) {
  let best = null;
  for (const j of Object.values(state.jobs)) if (j.key === key && (!best || j.createdAt > best.createdAt)) best = j;
  return best;
}

function addSlot(key, update, owner = null) {
  if (!state.slots.has(key)) state.slots.set(key, []);
  state.slots.get(key).push({ update, owner });
  update(jobFor(key), state.pending.has(key));
}

function refreshSlots() {
  for (const [key, slots] of state.slots) {
    const job = jobFor(key);
    for (const s of slots) s.update(job, state.pending.has(key));
  }
}

// Turns engine errors into something a person can act on.
function friendlyError(msg) {
  if (!msg) return 'Download failed';
  if (/Short read|HTTP 403|refused/i.test(msg)) return 'YouTube stopped sending this stream. Reload formats (top right) and retry.';
  if (/HTTP 4\d\d|expired/i.test(msg)) return 'The stream link expired. Reload formats (top right) and retry.';
  if (/network|Failed to fetch/i.test(msg)) return 'Network error. Check your connection and retry.';
  return msg.split('\n')[0];
}

function progressOf(job) {
  if (!job || job.status === 'queued') return { pct: null, text: 'Starting...' };
  if (job.status === 'downloading') {
    const pct = job.total ? job.downloaded / job.total : null;
    const parts = [pct != null ? `${Math.round(pct * 100)}%` : formatBytes(job.downloaded || 0)];
    if (job.speed > 0) parts.push(`${formatBytes(job.speed)}/s`);
    return { pct, text: parts.join(' · '), label: 'Downloading' };
  }
  if (job.status === 'merging') {
    const pct = job.mergeProgress || 0;
    return { pct, text: `Merging ${Math.round(pct * 100)}%`, label: 'Merging' };
  }
  if (job.status === 'saving') return { pct: 1, text: 'Saving...', label: 'Saving' };
  return { pct: 1, text: '' };
}

function ring(pct) {
  const r = 15;
  const c = 2 * Math.PI * r;
  const val = svgEl('circle', { class: 'val', cx: 18, cy: 18, r, 'stroke-dasharray': c, 'stroke-dashoffset': c * (1 - (pct ?? 0.25)) });
  const svg = svgEl('svg', { viewBox: '0 0 36 36' });
  svg.append(svgEl('circle', { class: 'track', cx: 18, cy: 18, r }), val);
  return el('div', { class: `ring${pct == null ? ' indet' : ''}` }, svg);
}

/** Wires a row's action area to its job: download button, live progress, saved or failed. */
function bindAction(li, act, sub, idleText, key, start) {
  addSlot(
    key,
    (job, pending) => {
      li.classList.remove('failed');
      sub.textContent = idleText;
      if (pending || (job && ACTIVE.has(job.status))) {
        const p = progressOf(job);
        const r = ring(p.pct);
        r.append(el('button', { title: 'Cancel', 'aria-label': 'Cancel download', onclick: () => job && send({ type: 'ytd:cancel', id: job.id }) }, icon()));
        const extra = job?.status === 'downloading' && job.total ? `${formatBytes(job.downloaded)} of ${formatBytes(job.total)}` : '';
        act.replaceChildren(el('div', { class: 'rowProg' }, el('b', {}, p.label || 'Starting'), p.text.replace(/^Merging /, '')), r);
        if (extra) sub.textContent = extra;
      } else if (job?.status === 'done') {
        act.replaceChildren(
          el('button', { class: 'doneBtn', title: 'Show in folder', onclick: () => send({ type: 'ytd:show', id: job.id }) }, icon(), 'Saved')
        );
      } else if (job?.status === 'failed') {
        li.classList.add('failed');
        sub.textContent = friendlyError(job.error);
        sub.title = job.error || '';
        act.replaceChildren(
          el('button', { class: 'dlBtn retry', title: 'Retry', 'aria-label': 'Retry download', onclick: () => retry(job, start) }, icon())
        );
      } else {
        act.replaceChildren(el('button', { class: 'dlBtn', title: 'Download', 'aria-label': 'Download', onclick: start }, icon()));
      }
    },
    li
  );
}

async function retry(job, start) {
  await send({ type: 'ytd:dismiss', id: job.id });
  start();
}

// ---------------------------------------------------------------------------
// Actions

const baseName = (suffix) => buildFilenameBase(state.settings, state.info, suffix);

function tags() {
  const i = state.info;
  return { title: i.title, artist: i.author, comment: `https://www.youtube.com/watch?v=${i.videoId}`, date: i.uploadDate || undefined };
}

function partOf(f, kind) {
  return {
    url: f.url,
    size: f.size,
    exactSize: f.exactSize,
    kind,
    language: f.audioTrack?.id?.split('.')[0] || f.language || null,
    trackName: f.audioTrack?.name || null,
  };
}

async function startJob(key, job, what) {
  if (state.pending.has(key)) return;
  const existing = jobFor(key);
  if (existing && ACTIVE.has(existing.status)) return;
  state.pending.add(key);
  refreshSlots();
  try {
    const res = await send({ type: 'ytd:start', job: { ...job, key, videoId: state.info.videoId, saveAs: state.settings.saveAs } });
    if (!res?.ok) throw new Error(res?.error || 'Could not start the download');
    // The job record lands in storage before the reply, so the slot already shows it.
    toast(`${what} started`);
  } catch (e) {
    toast(e.message || String(e), true);
  } finally {
    state.pending.delete(key);
    refreshSlots();
  }
}

function startVideo({ video, audio, key }) {
  const label = `${heightLabel(video)}${video.fps > 30 ? Math.round(video.fps) : ''}`;
  const parts = [partOf(video, video.hasAudio ? 'both' : 'video')];
  if (audio) parts.push(partOf(audio, 'audio'));
  startJob(
    key,
    {
      label: `${label} · ${state.info.title}`,
      filenameBase: baseName(`[${label}]`),
      parts,
      mode: 'mux',
      container: state.settings.container,
      rawExt: video.container,
      tags: tags(),
    },
    `${label} download`
  );
}

function startAudio(audio) {
  const lang = audio.audioTrack ? ` ${audio.audioTrack.name}` : '';
  startJob(
    audioKey(audio),
    {
      label: `Audio${lang} · ${state.info.title}`,
      filenameBase: baseName(`[audio${lang ? ` ${lang.trim()}` : ''}]`),
      parts: [partOf(audio, 'audio')],
      mode: 'mux',
      container: 'auto',
      rawExt: audio.fromMuxed ? 'mp4' : audio.codecs.includes('mp4a') ? 'm4a' : 'webm',
      tags: tags(),
    },
    'Audio download'
  );
}

async function downloadSubtitle(track, tlang, format) {
  const res = await chrome.tabs.sendMessage(state.tab.id, {
    type: 'ytd:subtitle',
    track,
    tlang,
    format,
    videoId: state.info.videoId,
    cfg: state.pageCfg,
    useAccount: state.settings.useAccount,
  });
  if (!res?.ok) throw new Error(res?.error || 'Subtitle request failed');
  const lang = tlang ? `${track.languageCode}-${tlang}` : track.languageCode + (track.kind === 'asr' ? '.auto' : '');
  const ext = format === 'json3' ? 'json' : format;
  await send({
    type: 'ytd:save-text',
    text: res.text,
    filename: `${baseName('')}.${lang}.${ext}`,
    mime: format === 'vtt' ? 'text/vtt' : format === 'json3' ? 'application/json' : 'text/plain',
    saveAs: state.settings.saveAs,
  });
}

async function ensureExtractor() {
  // The content script may be gone if the tab reloaded since the popup opened.
  try {
    await chrome.tabs.sendMessage(state.tab.id, { type: 'ytd:ping' });
  } catch {
    await chrome.scripting.executeScript({ target: { tabId: state.tab.id }, files: ['extractor.js'] });
  }
}

/** Button feedback for quick one-shot saves: busy, then a short "Saved" state. */
function withBusy(button, fn) {
  return async () => {
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Saving...';
    try {
      const msg = await fn();
      button.classList.add('ok');
      button.textContent = 'Saved';
      if (typeof msg === 'string') toast(msg);
      await new Promise((r) => setTimeout(r, 1600));
    } catch (e) {
      toast(e.message || String(e), true);
    } finally {
      button.classList.remove('ok');
      button.disabled = false;
      button.textContent = label;
    }
  };
}

function bindStaticUi() {
  document.querySelectorAll('.tabs button').forEach((b) =>
    b.addEventListener('click', () => {
      document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
      document.querySelectorAll('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab));
    })
  );
  $('videoOnly').addEventListener('change', () => state.info && render());
  $('audioLang').addEventListener('change', () => state.info && render());
  $('refresh').addEventListener('click', () => state.videoId && load(true).catch((e) => setStatus(e.message, 'error')));

  $('subDownload').addEventListener(
    'click',
    withBusy($('subDownload'), async () => {
      await ensureExtractor();
      const track = state.info.captions[Number($('subTrack').value)];
      const tlang = $('subTlang').disabled ? '' : $('subTlang').value;
      const format = $('subFormat').value;
      if (format !== state.settings.subtitleFormat) state.settings = await saveSettings({ subtitleFormat: format });
      await downloadSubtitle(track, tlang, format);
    })
  );
  $('subAll').addEventListener(
    'click',
    withBusy($('subAll'), async () => {
      await ensureExtractor();
      const format = $('subFormat').value;
      const failures = [];
      for (const track of state.info.captions) {
        try {
          await downloadSubtitle(track, '', format);
        } catch (e) {
          failures.push(track.name);
        }
      }
      if (failures.length === state.info.captions.length) throw new Error('No subtitle track could be downloaded.');
      if (failures.length) return `Saved, except: ${failures.join(', ')}`;
      return `${state.info.captions.length} subtitle files saved`;
    })
  );

  $('dlThumb').addEventListener(
    'click',
    withBusy($('dlThumb'), async () => {
      const id = state.info.videoId;
      const best = [...(state.info.thumbnails || [])].sort((a, b) => (b.width || 0) - (a.width || 0))[0];
      const candidates = [
        `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`,
        `https://i.ytimg.com/vi/${id}/sddefault.jpg`,
        best?.url,
        `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      ].filter(Boolean);
      for (const url of candidates) {
        const res = await fetch(url, { method: 'HEAD' }).catch(() => null);
        if (res?.ok) {
          const ext = url.includes('.webp') ? 'webp' : 'jpg';
          await send({ type: 'ytd:save-url', url, filename: `${baseName('')}.${ext}`, saveAs: state.settings.saveAs });
          return;
        }
      }
      throw new Error('No thumbnail found');
    })
  );
  $('dlDesc').addEventListener(
    'click',
    withBusy($('dlDesc'), () =>
      send({
        type: 'ytd:save-text',
        text: `${state.info.title}\nhttps://www.youtube.com/watch?v=${state.info.videoId}\n\n${state.info.description}\n`,
        filename: `${baseName('')}.description.txt`,
        saveAs: state.settings.saveAs,
      })
    )
  );
  $('dlMeta').addEventListener(
    'click',
    withBusy($('dlMeta'), () => {
      const i = state.info;
      const omit = (obj, keys) => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));
      const meta = {
        ...omit(i, ['formats', 'captions', 'attempts', 'fetchedAt', 'error']),
        url: `https://www.youtube.com/watch?v=${i.videoId}`,
        formats: i.formats.map((f) => omit(f, ['url'])),
        captions: i.captions.map((c) => omit(c, ['baseUrl', 'pageBaseUrl'])),
      };
      return send({
        type: 'ytd:save-text',
        text: JSON.stringify(meta, null, 2),
        filename: `${baseName('')}.info.json`,
        mime: 'application/json',
        saveAs: state.settings.saveAs,
      });
    })
  );
  $('dlUrls').addEventListener(
    'click',
    withBusy($('dlUrls'), () =>
      send({
        type: 'ytd:save-text',
        text: JSON.stringify(
          state.info.formats.map((f) => ({ itag: f.itag, mime: f.mime, codecs: f.codecs, quality: f.qualityLabel, size: f.size, url: f.url })),
          null,
          2
        ),
        filename: `${baseName('')}.urls.json`,
        mime: 'application/json',
        saveAs: state.settings.saveAs,
      })
    )
  );

  // Downloads dock
  $('dockHead').addEventListener('click', () => setDockOpen($('dockBody').hidden));
  $('clearJobs').addEventListener('click', () => send({ type: 'ytd:clear-finished' }));

  // Settings
  const fill = () => {
    const s = state.settings;
    $('setFolder').value = s.folder;
    $('setTemplate').value = s.filenameTemplate;
    $('setCodec').value = s.codecPref || 'compat';
    $('setContainer').value = s.container;
    $('setClients').value = s.clients.join(', ');
    $('setAccount').checked = s.useAccount;
    $('setSaveAs').checked = s.saveAs;
  };
  const toggleSettings = (open) => {
    if (open) fill();
    $('settings').hidden = !open;
    $('settingsBtn').classList.toggle('on', open);
    if (open) $('scroll').scrollTop = 0;
  };
  $('settingsBtn').addEventListener('click', () => toggleSettings($('settings').hidden));
  $('settingsCancel').addEventListener('click', () => toggleSettings(false));
  $('settingsSave').addEventListener('click', async () => {
    const clients = $('setClients')
      .value.split(/[\s,]+/)
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean);
    const before = state.settings;
    state.settings = await saveSettings({
      folder: $('setFolder').value.trim(),
      filenameTemplate: $('setTemplate').value.trim() || DEFAULT_SETTINGS.filenameTemplate,
      codecPref: $('setCodec').value,
      container: $('setContainer').value,
      clients: clients.length ? clients : DEFAULT_SETTINGS.clients,
      useAccount: $('setAccount').checked,
      saveAs: $('setSaveAs').checked,
    });
    toggleSettings(false);
    toast('Settings saved');
    const needsReload = before.useAccount !== state.settings.useAccount || before.clients.join() !== state.settings.clients.join();
    if (state.videoId && needsReload) load(true).catch((e) => setStatus(e.message, 'error'));
    else if (state.info) {
      state.codecChoice = {};
      render();
    }
  });
}

// ---------------------------------------------------------------------------
// Downloads dock

const STATUS_TEXT = {
  queued: 'Starting',
  downloading: 'Downloading',
  merging: 'Merging',
  saving: 'Saving',
  done: 'Saved',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function setDockOpen(open) {
  $('dockBody').hidden = !open;
  $('dock').classList.toggle('open', open);
  $('dockHead').setAttribute('aria-expanded', String(open));
}

function onJobs(jobs) {
  state.jobs = jobs;
  refreshSlots();
  renderDock();
}

function renderDock() {
  const list = Object.values(state.jobs).sort((a, b) => b.createdAt - a.createdAt);
  const dock = $('dock');
  dock.hidden = !list.length;
  if (!list.length) return setDockOpen(false);

  const active = list.filter((j) => ACTIVE.has(j.status));
  const done = list.filter((j) => j.status === 'done');
  const failed = list.filter((j) => j.status === 'failed');
  dock.classList.toggle('active', active.length > 0);
  dock.classList.toggle('allDone', !active.length && !failed.length && done.length > 0);
  dock.classList.toggle('hasFail', failed.length > 0);

  const summary = $('dockSummary');
  if (active.length) {
    const total = active.reduce((s, j) => s + (j.total || 0), 0);
    // Downloading counts for 90% of a job, merging and saving for the rest.
    const frac = (j) =>
      j.status === 'downloading' ? (j.total ? (j.downloaded || 0) / j.total : 0) * 0.9
        : j.status === 'merging' ? 0.9 + (j.mergeProgress || 0) * 0.09
          : j.status === 'saving' ? 0.99 : 0;
    const got = active.reduce((s, j) => s + frac(j) * (j.total || 0), 0);
    const speed = active.reduce((s, j) => s + (j.status === 'downloading' ? j.speed || 0 : 0), 0);
    const pct = total ? got / total : 0;
    $('dockBar').firstElementChild.style.width = `${(pct * 100).toFixed(1)}%`;
    summary.replaceChildren(
      `${active.length === 1 ? '1 download' : `${active.length} downloads`} in progress`,
      el('span', {}, ` · ${Math.round(pct * 100)}%${speed ? ` · ${formatBytes(speed)}/s` : ''}`)
    );
  } else {
    const parts = [];
    if (done.length) parts.push(`${done.length} saved`);
    if (failed.length) parts.push(`${failed.length} failed`);
    const other = list.length - done.length - failed.length;
    if (other) parts.push(`${other} cancelled`);
    summary.replaceChildren('Downloads', el('span', {}, ` · ${parts.join(', ')}`));
  }

  $('jobs').replaceChildren(
    ...list.map((j) => {
      const isActive = ACTIVE.has(j.status);
      const p = progressOf(j);
      let detail = STATUS_TEXT[j.status] || j.status;
      if (j.status === 'downloading' && j.total) {
        detail = `${formatBytes(j.downloaded)} of ${formatBytes(j.total)}${j.speed > 0 ? ` · ${formatBytes(j.speed)}/s` : ''}`;
      } else if (j.status === 'merging') detail = p.text;
      else if (j.status === 'done' && j.size) detail = `Saved · ${formatBytes(j.size)}`;
      else if (j.status === 'failed') detail = friendlyError(j.error);
      const button = (cls, title, iconVar, onclick) => {
        const ic = icon();
        ic.style.setProperty('--icon', `var(${iconVar})`);
        return el('button', { class: `smallBtn ${cls}`, title, 'aria-label': title, onclick }, ic);
      };
      return el(
        'li',
        { class: `job ${j.status}${isActive ? ' active' : ''}` },
        el(
          'div',
          { class: 'jobMain' },
          el('div', { class: 'jobTitle', title: j.title }, j.title),
          isActive ? el('div', { class: 'jobBar' }, el('div', { style: `width:${((p.pct ?? 0) * 100).toFixed(1)}%` })) : null,
          el('div', { class: 'jobState' }, detail)
        ),
        j.status === 'done' ? button('folder', 'Show in folder', '--i-folder', () => send({ type: 'ytd:show', id: j.id })) : null,
        isActive
          ? button('x', 'Cancel', '--i-x', () => send({ type: 'ytd:cancel', id: j.id }))
          : button('x', 'Remove from list', '--i-x', () => send({ type: 'ytd:dismiss', id: j.id }))
      );
    })
  );
}
