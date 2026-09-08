import type { TranscriptRow } from './youtube-transcript-resolve.js';

const TIMECODE =
  /^(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})/;

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Parses a WebVTT subtitle file into transcript rows, mirroring the shape of
 * the XML transcript parser: rolling-caption duplicates (typical for
 * auto-generated tracks) and inline timing tags are removed.
 */
export function parseVtt(vtt: string): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  const blocks = vtt.replace(/\r/g, '').split(/\n\n+/);
  let lastText = '';
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(
        (l) =>
          l !== '' &&
          !/^WEBVTT/i.test(l) &&
          !/^Kind:/i.test(l) &&
          !/^Language:/i.test(l) &&
          !/^NOTE\b/i.test(l) &&
          !/^\d+$/.test(l),
      );
    const idx = lines.findIndex((l) => TIMECODE.test(l));
    if (idx === -1) continue;
    const m = lines[idx].match(TIMECODE)!;
    const start = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
    const end = Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7]) + Number(m[8].padEnd(3, '0')) / 1000;
    const text = decodeEntities(lines.slice(idx + 1).join(' '))
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text || text === lastText) continue;
    lastText = text;
    rows.push({ text, offset: start, duration: Math.max(0, end - start) });
  }
  return rows;
}

/**
 * Extracts a language code from a yt-dlp output filename such as
 * "NYFGCESmikA.en.vtt", "NYFGCESmikA.en-orig.vtt" or "NYFGCESmikA.ru.vtt".
 */
export function langFromYtDlpFilename(filename: string): string {
  const m = filename.replace(/\.vtt$/i, '').match(/\.([A-Za-z]{2}(?:[-_][A-Za-z]{2,8})?)$/);
  if (!m) return '';
  return m[1].split(/[-_]/)[0].toLowerCase();
}

/**
 * Picks the best subtitle file produced by yt-dlp: manual tracks over
 * auto-generated ones ("orig" suffix marks the raw auto track).
 */
export function pickBestVttFile(files: string[]): string | undefined {
  const vtts = files.filter((f) => f.toLowerCase().endsWith('.vtt'));
  if (vtts.length === 0) return undefined;
  return [...vtts].sort((a, b) => score(b) - score(a))[0];
}

function score(f: string): number {
  let s = 0;
  if (!/-orig\.vtt$/i.test(f)) s += 2; // manual (or cleaned-up auto) track
  if (/(^|\.)(en|ru)([-_.]|$)/i.test(f)) s += 1;
  return s;
}
