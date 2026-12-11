// Lossless remuxing with Mediabunny: merges separate video and audio streams, or turns a
// fragmented DASH stream into a regular file, without re-encoding.

import {
  Input,
  Output,
  BlobSource,
  StreamTarget,
  ALL_FORMATS,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  EncodedAudioPacketSource,
  Mp4OutputFormat,
  WebMOutputFormat,
  MkvOutputFormat,
} from 'mediabunny';

const WEBM_CODECS = new Set(['vp8', 'vp9', 'av1', 'opus', 'vorbis']);

function pickContainer(requested, codecs, hasVideo) {
  const mp4 = new Mp4OutputFormat({ fastStart: false });
  const webm = new WebMOutputFormat();
  const mkv = new MkvOutputFormat();
  const supports = (fmt) => codecs.every((c) => fmt.getSupportedCodecs().includes(c));
  const byName = { mp4, webm, mkv };

  let order;
  if (requested && requested !== 'auto') order = [requested, 'mkv'];
  else if (codecs.every((c) => WEBM_CODECS.has(c))) order = ['webm', 'mkv'];
  else order = ['mp4', 'mkv'];

  for (const name of order) {
    const fmt = byName[name];
    if (fmt && supports(fmt)) {
      const ext = name === 'mp4' && !hasVideo ? 'm4a' : name;
      return { format: name === 'mp4' ? new Mp4OutputFormat({ fastStart: false }) : fmt, ext };
    }
  }
  throw new Error(`No container supports codecs: ${codecs.join(', ')}`);
}

/**
 * Copies the tracks of one or more downloaded streams into a single container without
 * re-encoding. `createWritable(ext)` must return a WritableStream accepting
 * { type: 'write', data, position } chunks (an OPFS FileSystemWritableFileStream does).
 */
export async function remuxFiles({ files, parts, container, tags: jobTags, signal, onProgress, createWritable }) {
  const inputs = files.map((file) => new Input({ source: new BlobSource(file), formats: ALL_FORMATS }));
  try {
    const tracks = [];
    for (let i = 0; i < inputs.length; i++) {
      const part = parts[i];
      if (part.kind !== 'audio') {
        const v = await inputs[i].getPrimaryVideoTrack();
        if (v) tracks.push({ track: v, type: 'video', part });
      }
      if (part.kind !== 'video') {
        const a = await inputs[i].getPrimaryAudioTrack();
        if (a) tracks.push({ track: a, type: 'audio', part });
      }
    }
    if (!tracks.length) throw new Error('No media tracks found in the downloaded streams');

    const codecs = await Promise.all(tracks.map((t) => t.track.getCodec()));
    if (codecs.some((c) => !c)) throw new Error('Unrecognised codec in downloaded stream');
    const hasVideo = tracks.some((t) => t.type === 'video');
    const { format, ext } = pickContainer(container, codecs, hasVideo);
    const writable = await createWritable(ext);
    const output = new Output({ format, target: new StreamTarget(writable) });

    const sources = [];
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      const meta = {};
      const lang = toIso6392(t.part.language);
      if (lang) meta.languageCode = lang;
      if (t.part.trackName) meta.name = t.part.trackName;
      if (t.type === 'video') {
        const src = new EncodedVideoPacketSource(codecs[i]);
        const rotation = await t.track.getRotation().catch(() => 0);
        if (rotation) meta.rotation = rotation;
        output.addVideoTrack(src, meta);
        sources.push(src);
      } else {
        const src = new EncodedAudioPacketSource(codecs[i]);
        output.addAudioTrack(src, meta);
        sources.push(src);
      }
    }
    if (jobTags) {
      const tags = { ...jobTags };
      if (tags.date) tags.date = new Date(tags.date);
      if (!(tags.date instanceof Date) || isNaN(tags.date)) delete tags.date;
      try {
        output.setMetadataTags(tags);
      } catch {
        /* tags are optional */
      }
    }
    await output.start();

    const duration = Math.max(...(await Promise.all(inputs.map((i) => i.computeDuration().catch(() => 0)))), 0.001);
    const iterators = tracks.map((t) => new EncodedPacketSink(t.track).packets());
    const decoderConfigs = await Promise.all(tracks.map((t) => t.track.getDecoderConfig()));
    const heads = await Promise.all(iterators.map((it) => it.next()));
    const first = tracks.map(() => true);
    let lastProgress = 0;

    // Interleave packets by timestamp so the muxer never has to buffer a whole track.
    for (;;) {
      if (signal?.aborted) {
        await output.cancel();
        throw new DOMException('Aborted', 'AbortError');
      }
      let pick = -1;
      for (let i = 0; i < heads.length; i++) {
        if (heads[i].done) continue;
        if (pick < 0 || heads[i].value.timestamp < heads[pick].value.timestamp) pick = i;
      }
      if (pick < 0) break;
      const packet = heads[pick].value;
      await sources[pick].add(packet, first[pick] && decoderConfigs[pick] ? { decoderConfig: decoderConfigs[pick] } : undefined);
      first[pick] = false;
      heads[pick] = await iterators[pick].next();
      const progress = Math.min(1, packet.timestamp / duration);
      if (progress - lastProgress > 0.01) {
        lastProgress = progress;
        onProgress?.(progress);
      }
    }
    for (const s of sources) s.close();
    await output.finalize();
    return { ext };
  } finally {
    for (const input of inputs) input.dispose?.();
  }
}

const ISO6392 = {
  af: 'afr', ar: 'ara', az: 'aze', be: 'bel', bg: 'bul', bn: 'ben', bs: 'bos', ca: 'cat', cs: 'ces', cy: 'cym',
  da: 'dan', de: 'deu', el: 'ell', en: 'eng', es: 'spa', et: 'est', eu: 'eus', fa: 'fas', fi: 'fin', fil: 'fil',
  fr: 'fra', ga: 'gle', gl: 'glg', gu: 'guj', he: 'heb', iw: 'heb', hi: 'hin', hr: 'hrv', hu: 'hun', hy: 'hye',
  id: 'ind', is: 'isl', it: 'ita', ja: 'jpn', ka: 'kat', kk: 'kaz', km: 'khm', kn: 'kan', ko: 'kor', lt: 'lit',
  lv: 'lav', mk: 'mkd', ml: 'mal', mn: 'mon', mr: 'mar', ms: 'msa', my: 'mya', ne: 'nep', nl: 'nld', no: 'nor',
  nb: 'nob', pa: 'pan', pl: 'pol', pt: 'por', ro: 'ron', ru: 'rus', si: 'sin', sk: 'slk', sl: 'slv', sq: 'sqi',
  sr: 'srp', sv: 'swe', sw: 'swa', ta: 'tam', te: 'tel', th: 'tha', tr: 'tur', uk: 'ukr', ur: 'urd', uz: 'uzb',
  vi: 'vie', zh: 'zho', zu: 'zul',
};

function toIso6392(lang) {
  if (!lang) return null;
  const base = String(lang).toLowerCase().split(/[-_.]/)[0];
  if (base.length === 3) return base;
  return ISO6392[base] || null;
}
