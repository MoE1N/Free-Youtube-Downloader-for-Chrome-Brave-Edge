// Content script, injected on demand into a YouTube tab (isolated world).
//
// Requests made from here are same-origin with www.youtube.com, so the browser attaches
// the signed-in user's cookies automatically and youtubei.js signs InnerTube calls with
// a SAPISIDHASH built from the SAPISID cookie. That is what unlocks age-restricted,
// private-but-shared, and members-only videos the account can watch.
//
// YouTube's player script is never evaluated here: deciphering is forwarded to a
// sandboxed extension page (see sandbox.js) through the service worker.

import { Innertube, Platform, Log } from 'youtubei.js/web';
import { json3ToCues, segmentsToCues, renderCues } from './subtitles.js';

if (!globalThis.__ytdExtractorLoaded) {
  globalThis.__ytdExtractorLoaded = true;
  init();
}

function init() {
  try {
    Log.setLevel(Log.Level.ERROR);
  } catch {
    /* older builds */
  }

  Platform.shim.eval = async (data) => {
    const res = await chrome.runtime.sendMessage({ type: 'ytd:eval', code: data.output });
    if (!res || res.error) throw new Error(`Decipher failed: ${res ? res.error : 'no response'}`);
    return res.result;
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'ytd:analyze') {
      analyze(msg)
        .then((info) => sendResponse({ ok: true, info }))
        .catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
      return true;
    }
    if (msg?.type === 'ytd:subtitle') {
      fetchSubtitle(msg)
        .then((text) => sendResponse({ ok: true, text }))
        .catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
      return true;
    }
    if (msg?.type === 'ytd:ping') {
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
}

// ---------------------------------------------------------------------------
// Session

const sessions = new Map();

// Clients that reject account auth (INVALID_ARGUMENT) and must be called as a guest.
const GUEST_ONLY = new Set(['IOS', 'ANDROID_VR', 'VISIONOS', 'ANDROID']);
// Clients that only work with an account.
const AUTH_ONLY = new Set(['WEB_CREATOR']);

function hasAuthCookie() {
  return /(?:^|;\s*)(?:SAPISID|__Secure-3PAPISID)=/.test(document.cookie);
}

/**
 * Returns a youtubei.js instance. The signed-in one sends the page's cookies and a
 * SAPISIDHASH; the guest one sends no cookies at all.
 */
async function getSession(cfg, signedIn) {
  const key = [cfg.playerId, cfg.sessionIndex, cfg.delegatedSessionId, signedIn].join('|');
  if (sessions.has(key)) return sessions.get(key);

  const promise = Innertube.create({
    fetch: signedIn
      ? (input, init) => fetch(input, init)
      : (input, init) => fetch(input, { ...init, credentials: 'omit' }),
    cookie: signedIn ? normalizeCookie(document.cookie) : undefined,
    retrieve_player: true,
    player_id: cfg.playerId || undefined,
    visitor_data: signedIn ? cfg.visitorData || undefined : undefined,
    account_index: signedIn ? Number(cfg.sessionIndex) || 0 : 0,
    on_behalf_of_user: signedIn ? cfg.delegatedSessionId || undefined : undefined,
    lang: cfg.hl || 'en',
    location: cfg.gl || undefined,
    generate_session_locally: true,
    enable_session_cache: false,
  });

  sessions.set(key, promise);
  promise.catch(() => sessions.delete(key));
  return promise;
}

// youtubei.js reads SAPISID out of the cookie string. Some accounts only expose the
// __Secure-3PAPISID variant to scripts, which carries the same value.
function normalizeCookie(cookie) {
  if (/(?:^|;\s*)SAPISID=/.test(cookie)) return cookie;
  const m = cookie.match(/(?:^|;\s*)__Secure-3PAPISID=([^;]+)/);
  return m ? `${cookie}; SAPISID=${m[1]}` : cookie;
}

// ---------------------------------------------------------------------------
// Analysis

const KINDS = ['video', 'audio', 'muxed'];
const kindOf = (f) => (f.hasVideo && f.hasAudio ? 'muxed' : f.hasVideo ? 'video' : 'audio');

/**
 * Builds the format list from several clients, because no single one is enough any more:
 * guest clients serve every video quality but cap audio-only streams at 1 MB without a
 * PO token, while the combined 360p stream of MWEB still downloads in full. Each kind of
 * stream (video-only, audio-only, combined) is taken from the first client whose stream
 * of that kind loads past the 1 MB mark.
 */
async function analyze({ videoId, cfg, clients, useAccount, pageCaptions, forceClient }) {
  cfg ||= {};
  const loggedIn = useAccount !== false && hasAuthCookie();
  const order = (forceClient ? [forceClient] : clients).filter((c) => loggedIn || !AUTH_ONLY.has(c));
  const attempts = [];
  const pools = {};
  let metaInfo = null;
  let anyInfo = null;
  // Without a PO token YouTube stops serving a stream after about its first minute.
  const pot = await borrowPoToken(videoId);

  for (const client of order) {
    if (pools.video && pools.audio) break;
    try {
      const signedIn = loggedIn && !GUEST_ONLY.has(client);
      const yt = await getSession(cfg, signedIn);
      const info = await yt.getBasicInfo(videoId, { client });
      anyInfo ||= info;
      const ps = info.playability_status || {};
      if (ps.status && ps.status !== 'OK') {
        attempts.push({ client, error: `${ps.status}: ${ps.reason || 'not playable'}` });
        continue;
      }
      if (info.basic_info?.is_live) {
        throw new Error('This is a live stream. Download it after the broadcast ends.');
      }
      metaInfo ||= info;
      const formats = await collectFormats(info, yt, client, pot);
      if (!formats.length) {
        attempts.push({ client, error: 'No downloadable formats (DRM or SABR only).' });
        continue;
      }
      for (const kind of KINDS) {
        if (pools[kind]) continue;
        const list = formats.filter((f) => kindOf(f) === kind);
        if (!list.length) continue;
        const status = await probe(representative(list, kind));
        if (status === 200) {
          for (const f of list) f.client = client;
          pools[kind] = { client, signedIn, formats: list };
        } else {
          attempts.push({ client, error: `${kind} streams refused (HTTP ${status})${status === 403 ? ', likely needs a PO token' : ''}` });
        }
      }
    } catch (e) {
      if (/live stream/.test(e.message)) throw e;
      attempts.push({ client, error: e.message || String(e) });
    }
  }

  if (pools.video || pools.muxed) {
    const used = KINDS.filter((k) => pools[k]);
    const formats = used.flatMap((k) => pools[k].formats);
    const clientLabel = [...new Set(used.map((k) => pools[k].client))].join(' + ');
    const result = buildResult(metaInfo, formats, clientLabel, loggedIn, used.some((k) => pools[k].signedIn), attempts, pageCaptions, videoId);
    result.poToken = !!pot;
    const tips = [];
    if (!pot) tips.push('No PO token could be borrowed (the video has no captions or the player is not ready).');
    if (!loggedIn) tips.push('Signing in to YouTube unlocks every quality.');
    if (!pools.video && pools.muxed) {
      result.notice = `Only the combined 360p stream downloads in full for this video. ${tips.join(' ')}`.trim();
    } else if (!pools.audio && pools.muxed) {
      result.notice = `Separate audio streams were refused, so audio comes from the combined 360p stream (AAC ~96 kbps). ${tips.join(' ')}`.trim();
    }
    return result;
  }

  const detail = attempts.map((a) => `${a.client}: ${a.error}`).join('\n');
  const message = `No client returned working streams.${loggedIn ? '' : ' You are not signed in; restricted videos need a signed-in session.'}\n${detail}`;
  // Still surface metadata and captions so subtitles and thumbnails stay downloadable.
  const info = metaInfo || anyInfo;
  if (info?.basic_info?.title) {
    const meta = buildResult(info, [], null, loggedIn, false, attempts, pageCaptions, videoId);
    meta.error = message;
    return meta;
  }
  throw new Error(message);
}

const POT_CLIENT = /^(WEB|MWEB|TVHTML5)/; // clients whose stream URLs accept a web PO token

/**
 * YouTube's own web player mints a PO token bound to the video and sends it with its
 * caption requests. Borrow it (the service worker briefly toggles captions if needed).
 */
async function borrowPoToken(videoId) {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'ytd:capture-caption-url', videoId });
    return res?.url ? new URL(res.url, location.origin).searchParams.get('pot') : null;
  } catch {
    return null;
  }
}

function representative(list, kind) {
  // The largest video stream and the smallest audio one are the strictest checks.
  const sorted = [...list].sort((a, b) => (b.size || 0) - (a.size || 0));
  return kind === 'audio' ? sorted[sorted.length - 1] : sorted[0];
}

// Without a valid PO token YouTube serves only about the first minute of a stream, so the
// check reads from three quarters of the way in.
async function probe(format) {
  const size = format.exactSize ? format.size : 0;
  const start = size > 2_000_000 ? Math.floor(size * 0.75) : 0;
  const res = await chrome.runtime.sendMessage({ type: 'ytd:probe', url: format.url, range: `${start}-${start + 1023}` });
  return res?.ok ? 200 : res?.status || 0;
}

async function collectFormats(info, yt, client, pot) {
  const sd = info.streaming_data;
  if (!sd) return [];
  const raw = [...(sd.formats || []), ...(sd.adaptive_formats || [])];
  const durationMs = (info.basic_info?.duration || 0) * 1000;
  const out = [];
  for (const f of raw) {
    if (f.drm_families?.length || f.is_type_otf) continue;
    if (!f.url && !f.signature_cipher && !f.cipher) continue;
    let url;
    try {
      url = await f.decipher(yt.session.player);
    } catch (e) {
      console.warn('[YT-D] decipher failed for itag', f.itag, e);
      continue;
    }
    if (!url || /[?&]sabr=1/.test(url)) continue;
    if (pot) {
      const u = new URL(url);
      if (POT_CLIENT.test(u.searchParams.get('c') || '') && !u.searchParams.has('pot')) {
        u.searchParams.set('pot', pot);
        url = u.toString();
      }
    }
    const [mime, codecsPart] = f.mime_type.split(';');
    const codecs = (codecsPart || '').replace(/.*codecs="?([^"]*)"?.*/, '$1').trim();
    const ct = f.color_info?.transfer_characteristics || '';
    const bitrate = f.average_bitrate || f.bitrate || 0;
    out.push({
      itag: f.itag,
      url,
      mime: mime.trim(),
      container: mime.includes('webm') ? 'webm' : 'mp4',
      codecs,
      hasVideo: f.has_video,
      hasAudio: f.has_audio,
      width: f.width,
      height: f.height,
      fps: f.fps,
      qualityLabel: f.quality_label,
      bitrate,
      size: f.content_length || (bitrate && (f.approx_duration_ms || durationMs) ? Math.round((bitrate * (f.approx_duration_ms || durationMs)) / 8000) : 0),
      exactSize: !!f.content_length,
      hdr: /SMPTE2084|ARIB_STD_B67|HLG|PQ/i.test(ct),
      audioQuality: f.audio_quality,
      sampleRate: f.audio_sample_rate,
      channels: f.audio_channels,
      isDrc: !!f.is_drc,
      language: f.language || null,
      audioTrack: f.audio_track
        ? { id: f.audio_track.id, name: f.audio_track.display_name, isDefault: !!f.audio_track.audio_is_default }
        : null,
      isOriginal: !!f.is_original,
      isDubbed: !!(f.is_dubbed || f.is_auto_dubbed),
      isDescriptive: !!f.is_descriptive,
    });
  }
  return out;
}

function buildResult(info, formats, client, loggedIn, signedIn, attempts, pageCaptions, videoId) {
  const b = info.basic_info || {};
  const thumbs = (b.thumbnail || []).map((t) => ({ url: t.url, width: t.width, height: t.height }));
  const captions = mergeCaptions(info.captions?.caption_tracks || [], pageCaptions?.tracks || []);
  const translationLanguages = (info.captions?.translation_languages || []).map((l) => ({
    code: l.language_code,
    name: l.language_name?.toString?.() || l.language_code,
  }));
  if (!translationLanguages.length && pageCaptions?.translationLanguages) {
    translationLanguages.push(...pageCaptions.translationLanguages);
  }
  return {
    videoId: b.id || videoId,
    title: b.title || '',
    author: b.author || b.channel?.name || '',
    channelId: b.channel_id || b.channel?.id || '',
    duration: b.duration || 0,
    viewCount: b.view_count ?? null,
    uploadDate: b.upload_date || b.publish_date || '',
    description: b.short_description || '',
    keywords: b.keywords || b.tags || [],
    category: b.category || '',
    isFamilySafe: b.is_family_safe,
    isUnlisted: b.is_unlisted,
    thumbnails: thumbs,
    client,
    loggedIn,
    usedAccount: signedIn,
    attempts,
    formats,
    captions,
    translationLanguages,
    fetchedAt: Date.now(),
  };
}

function mergeCaptions(clientTracks, pageTracks) {
  const byKey = new Map();
  const keyOf = (lang, kind, vss) => vss || `${kind || ''}.${lang}`;
  for (const t of clientTracks) {
    byKey.set(keyOf(t.language_code, t.kind, t.vss_id), {
      languageCode: t.language_code,
      name: t.name?.toString?.() || t.language_code,
      kind: t.kind || '',
      vssId: t.vss_id,
      isTranslatable: !!t.is_translatable,
      baseUrl: t.base_url,
      pageBaseUrl: null,
    });
  }
  for (const t of pageTracks) {
    const key = keyOf(t.languageCode, t.kind, t.vssId);
    const existing = byKey.get(key);
    if (existing) existing.pageBaseUrl = t.baseUrl;
    else
      byKey.set(key, {
        languageCode: t.languageCode,
        name: t.name || t.languageCode,
        kind: t.kind || '',
        vssId: t.vssId,
        isTranslatable: !!t.isTranslatable,
        baseUrl: null,
        pageBaseUrl: t.baseUrl,
      });
  }
  return [...byKey.values()].sort((a, b) => (a.kind === 'asr') - (b.kind === 'asr') || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Subtitles

async function fetchSubtitle({ track, tlang, format, videoId, cfg, useAccount }) {
  const candidates = [track.baseUrl, track.pageBaseUrl].filter(Boolean);
  const errors = [];

  for (const base of candidates) {
    const cues = await tryTimedText(base, tlang, format, errors);
    if (cues) return finish(cues);
  }

  // Newer web caption URLs need a PO token. Borrow the one the page's own player used.
  if (track.pageBaseUrl) {
    const captured = await chrome.runtime.sendMessage({ type: 'ytd:capture-caption-url', videoId });
    if (captured?.url) {
      const merged = withPlayerParams(track.pageBaseUrl, captured.url);
      const cues = await tryTimedText(merged, tlang, format, errors);
      if (cues) return finish(cues);
    } else if (captured?.error) {
      errors.push(captured.error);
    }
  }

  // Last resort: the "Show transcript" panel (original language only).
  if (!tlang) {
    try {
      const cues = await transcriptCues(videoId, track, cfg, useAccount);
      if (cues?.length) return finish(cues);
    } catch (e) {
      errors.push(`transcript: ${e.message}`);
    }
  }
  throw new Error(`Could not fetch subtitles.\n${errors.join('\n')}`);

  function finish(cues) {
    if (format === 'json3') return JSON.stringify(cues, null, 1);
    return renderCues(cues, format);
  }
}

async function tryTimedText(base, tlang, _format, errors) {
  try {
    const url = new URL(base, location.origin);
    url.searchParams.set('fmt', 'json3');
    if (tlang) url.searchParams.set('tlang', tlang);
    else url.searchParams.delete('tlang');
    const res = await fetch(url, { credentials: 'include' });
    const body = await res.text();
    if (!res.ok) {
      errors.push(`timedtext HTTP ${res.status}`);
      return null;
    }
    if (!body.trim()) {
      errors.push('timedtext returned an empty body (PO token required)');
      return null;
    }
    const cues = json3ToCues(JSON.parse(body));
    if (!cues.length) {
      errors.push('timedtext had no cues');
      return null;
    }
    return cues;
  } catch (e) {
    errors.push(`timedtext: ${e.message}`);
    return null;
  }
}

const PLAYER_PARAMS = ['pot', 'potc', 'c', 'cver', 'cplayer', 'cbr', 'cbrver', 'cos', 'cosver', 'cplatform', 'xorb', 'xobt', 'xovt'];

function withPlayerParams(base, captured) {
  const url = new URL(base, location.origin);
  const src = new URL(captured, location.origin);
  for (const p of PLAYER_PARAMS) {
    const v = src.searchParams.get(p);
    if (v != null) url.searchParams.set(p, v);
  }
  return url.toString();
}

async function transcriptCues(videoId, track, cfg, useAccount) {
  const yt = await getSession(cfg || {}, useAccount !== false && hasAuthCookie());
  const info = await yt.getInfo(videoId);
  let tr = await info.getTranscript();
  if (tr.selectedLanguage !== track.name && tr.languages.includes(track.name)) {
    tr = await tr.selectLanguage(track.name);
  }
  const segs = tr.transcript?.content?.body?.initial_segments || [];
  return segmentsToCues(
    segs
      .filter((s) => s.snippet)
      .map((s) => ({ start: s.start_ms, end: s.end_ms, text: s.snippet.toString() }))
  );
}
