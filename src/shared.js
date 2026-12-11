// Helpers shared by the popup, service worker and offscreen engine.

export const DEFAULT_SETTINGS = {
  // InnerTube clients tried in order.
  //  WEB_CREATOR: needs a signed-in session, returns every quality with plain URLs (only the
  //               "n" throttling parameter needs deciphering). Unlocks age-restricted videos.
  //  IOS:         guest only (rejects account auth), every quality, nothing to decipher.
  //  MWEB:        SABR-only for separate streams, but its combined 360p stream downloads in
  //               full, which makes it the audio source of last resort for guests.
  // Formats are combined across clients: see analyze() in extractor.js.
  clients: ['WEB_CREATOR', 'IOS', 'MWEB', 'ANDROID_VR', 'TV', 'WEB_EMBEDDED'],
  settingsVersion: 3,
  container: 'auto', // auto | mp4 | mkv | webm
  codecPref: 'compat', // compat (H.264 first) | efficient (AV1, then VP9)
  saveAs: false,
  folder: 'YouTube',
  filenameTemplate: '{title} [{id}]',
  subtitleFormat: 'srt', // srt | vtt | txt | json3
  useAccount: true,
};

export async function getSettings() {
  const stored = (await chrome.storage.sync.get('settings')).settings || {};
  // Older versions defaulted to a client order that no longer yields every quality.
  if ((stored.settingsVersion || 1) < DEFAULT_SETTINGS.settingsVersion) {
    delete stored.clients;
    stored.settingsVersion = DEFAULT_SETTINGS.settingsVersion;
  }
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.sync.set({ settings: next });
  return next;
}

export function parseVideoId(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\.|^m\.|^music\./, '');
  if (host === 'youtu.be') return clean(url.pathname.slice(1));
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  if (url.pathname === '/watch') return clean(url.searchParams.get('v'));
  const m = url.pathname.match(/^\/(?:shorts|embed|live|v|e)\/([\w-]{11})/);
  return m ? m[1] : null;

  function clean(id) {
    return id && /^[\w-]{11}$/.test(id.slice(0, 11)) ? id.slice(0, 11) : null;
  }
}

export function sanitizeFilename(name) {
  return (
    String(name)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/:*?"<>|~]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 180) || 'download'
  );
}

// Returns a downloads-relative path without extension, e.g. "YouTube/Title [id] [1080p]".
export function buildFilenameBase(settings, info, suffix) {
  const base = settings.filenameTemplate
    .replaceAll('{title}', info.title || info.videoId)
    .replaceAll('{id}', info.videoId)
    .replaceAll('{author}', info.author || '')
    .replaceAll('{date}', info.uploadDate || '');
  const name = sanitizeFilename(suffix ? `${base} ${suffix}` : base);
  const folder = settings.folder
    ? settings.folder
        .split('/')
        .map(sanitizeFilename)
        .filter(Boolean)
        .join('/')
    : '';
  return (folder ? `${folder}/` : '') + name;
}

export function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

export function formatDuration(sec) {
  if (!sec && sec !== 0) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return (h ? `${h}:` : '') + `${mm}:${String(s).padStart(2, '0')}`;
}

export function codecFamily(codecs = '') {
  const c = codecs.toLowerCase();
  if (c.startsWith('avc1') || c.startsWith('avc3')) return 'H.264';
  if (c.startsWith('hev1') || c.startsWith('hvc1')) return 'H.265';
  if (c.startsWith('vp09') || c.startsWith('vp9')) return 'VP9';
  if (c.startsWith('vp8')) return 'VP8';
  if (c.startsWith('av01')) return 'AV1';
  if (c.startsWith('mp4a')) return 'AAC';
  if (c.startsWith('opus')) return 'Opus';
  if (c.startsWith('ec-3')) return 'E-AC-3';
  if (c.startsWith('ac-3')) return 'AC-3';
  return codecs.split('.')[0] || '?';
}
