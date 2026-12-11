// Converts YouTube timed text (json3) or transcript segments into SRT, VTT or plain text.

/**
 * @typedef {{ start: number, end: number, text: string }} Cue  times in milliseconds
 */

/** Parses YouTube's json3 timed text into cues. Handles both manual and auto (ASR) tracks. */
export function json3ToCues(json) {
  const events = (json && json.events) || [];
  const raw = [];
  for (const ev of events) {
    if (!ev.segs) continue;
    const text = ev.segs
      .map((s) => s.utf8 || '')
      .join('')
      .replace(/​/g, '')
      .trim();
    if (!text) continue;
    const start = ev.tStartMs || 0;
    const end = start + (ev.dDurationMs || 0);
    raw.push({ start, end, text });
  }
  // Auto captions use rolling windows that overlap. Clip each cue at the next start
  // so players do not stack two lines on top of each other.
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i].end > raw[i + 1].start && raw[i + 1].start > raw[i].start) raw[i].end = raw[i + 1].start;
  }
  return raw.filter((c) => c.end > c.start);
}

export function segmentsToCues(segments) {
  return segments
    .map((s) => ({ start: Number(s.start), end: Number(s.end), text: String(s.text || '').trim() }))
    .filter((c) => c.text && c.end > c.start);
}

function ts(ms, sep) {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = Math.floor(ms % 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)}${sep}${p(r, 3)}`;
}

export function cuesToSrt(cues) {
  return cues.map((c, i) => `${i + 1}\n${ts(c.start, ',')} --> ${ts(c.end, ',')}\n${c.text}\n`).join('\n');
}

export function cuesToVtt(cues) {
  return 'WEBVTT\n\n' + cues.map((c) => `${ts(c.start, '.')} --> ${ts(c.end, '.')}\n${c.text}\n`).join('\n');
}

export function cuesToText(cues) {
  // Join into paragraphs, starting a new one at long pauses.
  const out = [];
  let para = [];
  let lastEnd = 0;
  for (const c of cues) {
    if (para.length && c.start - lastEnd > 2500) {
      out.push(para.join(' '));
      para = [];
    }
    para.push(c.text.replace(/\n/g, ' '));
    lastEnd = c.end;
  }
  if (para.length) out.push(para.join(' '));
  return out.join('\n\n') + '\n';
}

export function renderCues(cues, format) {
  if (format === 'vtt') return cuesToVtt(cues);
  if (format === 'txt') return cuesToText(cues);
  return cuesToSrt(cues);
}
