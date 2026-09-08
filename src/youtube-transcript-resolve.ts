import crypto from 'node:crypto';

const INNERTUBE_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const WEB_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// YouTube bot-checks datacenter IPs ("Sign in to confirm you're not a bot" /
// LOGIN_REQUIRED). Logged-in cookies are the reliable way through: set
// REBOX_YOUTUBE_COOKIE to a browser "Cookie:" header string (needs at least
// SID/HSID/SSID/SAPISID/APISID + VISITOR_INFO1_LIVE). When SAPISID is present,
// innertube requests get a proper SAPISIDHASH Authorization header.
export function youtubeCookie(): string {
  return (process.env.REBOX_YOUTUBE_COOKIE ?? '').trim();
}

function hasYoutubeCookie(): boolean {
  return youtubeCookie().length > 0;
}

function sapisidAuthHeader(origin = 'https://www.youtube.com'): Record<string, string> {
  const cookie = youtubeCookie();
  const m = cookie.match(/SAPISID=([^\s;]+)/);
  if (!m) return {};
  const sapisid = m[1];
  const ts = Math.floor(Date.now() / 1000);
  const hash = crypto.createHash('sha1').update(`${ts}_${sapisid}_${origin}`).digest('hex');
  return { Authorization: `SAPISIDHASH ${ts}_${hash}`, Origin: origin };
}

// Multiple innertube clients are tried in order: datacenter IPs (Cloud Run, GCP, AWS)
// often get degraded responses ("bot check") for a specific client while others still
// return captionTracks. Keep versions reasonably recent — stale ones get downgraded first.
type InnertubeClient = {
  label: string;
  clientName: string;
  clientVersion: string;
  userAgent: string;
  headers?: Record<string, string>;
};

const INNERTUBE_CLIENTS: InnertubeClient[] = [
  {
    label: 'ANDROID',
    clientName: 'ANDROID',
    clientVersion: '20.10.38',
    userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
  },
  {
    label: 'IOS',
    clientName: 'IOS',
    clientVersion: '20.10.4',
    userAgent:
      'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)',
  },
  {
    label: 'WEB',
    clientName: 'WEB',
    clientVersion: '2.20260901.01.00',
    userAgent: WEB_UA,
    headers: {
      Origin: 'https://www.youtube.com',
      Referer: 'https://www.youtube.com/',
      'X-Youtube-Client-Name': '1',
      'X-Youtube-Client-Version': '2.20260901.01.00',
    },
  },
];

export type YoutubeCaptionTrack = {
  languageCode: string;
  baseUrl: string;
  kind?: string;
};

export type TranscriptRow = { text: string; duration: number; offset: number; lang?: string };

function parseInlineJson(html: string, globalName: string): unknown | null {
  const prefix = `var ${globalName} = `;
  const start = html.indexOf(prefix);
  if (start === -1) return null;
  let depth = 0;
  const from = start + prefix.length;
  for (let i = from; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(from, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function sortCaptionTracksManualFirst(tracks: YoutubeCaptionTrack[]): YoutubeCaptionTrack[] {
  return [...tracks].sort((a, b) => {
    const rank = (t: YoutubeCaptionTrack) => (t.kind === 'asr' ? 1 : 0);
    return rank(a) - rank(b);
  });
}

export async function listCaptionTracks(
  videoId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YoutubeCaptionTrack[] | undefined> {
  // With logged-in cookies the WEB client is the one that actually uses them.
  const clients = hasYoutubeCookie()
    ? [...INNERTUBE_CLIENTS].sort((a, b) => (a.label === 'WEB' ? -1 : b.label === 'WEB' ? 1 : 0))
    : INNERTUBE_CLIENTS;
  for (const client of clients) {
    try {
      const authHeaders = client.label === 'WEB' ? sapisidAuthHeader() : {};
      const res = await fetchImpl(INNERTUBE_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': client.userAgent,
          ...(hasYoutubeCookie() ? { Cookie: youtubeCookie() } : {}),
          ...(client.headers ?? {}),
          ...authHeaders,
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: client.clientName,
              clientVersion: client.clientVersion,
              hl: 'en',
              gl: 'US',
            },
          },
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      });
      if (!res.ok) {
        console.warn(`[youtube-transcript] innertube ${client.label}: HTTP ${res.status}`);
        continue;
      }
      const json = (await res.json()) as {
        playabilityStatus?: { status?: string; reason?: string };
        captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: YoutubeCaptionTrack[] } };
      };
      const tracks = json?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (Array.isArray(tracks) && tracks.length > 0) return tracks;
      const ps = json?.playabilityStatus;
      console.warn(
        `[youtube-transcript] innertube ${client.label}: no captionTracks (playability=${ps?.status ?? 'unknown'}${ps?.reason ? `, reason=${ps.reason}` : ''})`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[youtube-transcript] innertube ${client.label}: ${msg}`);
    }
  }
  return undefined;
}

export async function listCaptionTracksFromWatchPage(
  videoId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<YoutubeCaptionTrack[]> {
  const html = await (
    await fetchImpl(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
      headers: {
        'User-Agent': WEB_UA,
        'Accept-Language': 'en-US,en;q=0.9',
        ...(hasYoutubeCookie() ? { Cookie: youtubeCookie() } : {}),
      },
    })
  ).text();

  if (html.includes('class="g-recaptcha"')) {
    throw new Error(
      'YouTube is receiving too many requests from this IP and now requires solving a captcha to continue',
    );
  }
  if (!html.includes('"playabilityStatus":')) {
    throw new Error(`The video is no longer available (${videoId})`);
  }

  const player = parseInlineJson(html, 'ytInitialPlayerResponse') as {
    playabilityStatus?: { status?: string; reason?: string };
    captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: YoutubeCaptionTrack[] } };
  } | null;
  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(tracks) || tracks.length === 0) {
    const ps = player?.playabilityStatus;
    throw new Error(
      `Transcript is disabled on this video (${videoId}) [watch-page playability=${ps?.status ?? 'unknown'}${ps?.reason ? `, reason=${ps.reason}` : ''}]`,
    );
  }
  return tracks;
}

export async function fetchTranscriptForTrack(
  YoutubeTranscript: {
    parseTranscriptXml: (xml: string, lang: string) => TranscriptRow[];
  },
  track: YoutubeCaptionTrack,
  fetchImpl: typeof fetch = fetch,
): Promise<TranscriptRow[] | null> {
  try {
    let baseUrl: string;
    try {
      baseUrl = track.baseUrl;
      if (!new URL(baseUrl).hostname.endsWith('.youtube.com')) return null;
    } catch {
      return null;
    }

    const res = await fetchImpl(baseUrl, {
      headers: {
        'User-Agent': WEB_UA,
        ...(hasYoutubeCookie() ? { Cookie: youtubeCookie() } : {}),
      },
    });
    if (!res.ok) return null;
    const xml = await res.text();
    const rows = YoutubeTranscript.parseTranscriptXml(xml, track.languageCode);
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}
