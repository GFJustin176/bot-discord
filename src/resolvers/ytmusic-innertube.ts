import type { CompactTrack, TrackSource } from '../queue/track.js';

const INNERTUBE_NEXT_URL = 'https://music.youtube.com/youtubei/v1/next?prettyPrint=false';
const DEFAULT_TIMEOUT_MS = 4_000;

export interface InnerTubeRadioItem {
  readonly track: CompactTrack;
  readonly artists: readonly string[];
  readonly albumId?: string;
  readonly views?: number;
  readonly likes?: number;
  readonly rank: number;
}

export interface InnerTubeGenreChip {
  readonly label: string;
  readonly playlistId: string;
  readonly params?: string;
}

export interface InnerTubeRadioResult {
  readonly items: readonly InnerTubeRadioItem[];
  readonly genreChips: readonly InnerTubeGenreChip[];
}

export interface FetchYoutubeMusicRadioOptions {
  readonly playlistId?: string;
  readonly params?: string;
  readonly targetSource?: TrackSource;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface TextRun {
  readonly text?: string;
  readonly navigationEndpoint?: {
    readonly browseEndpoint?: {
      readonly browseId?: string;
      readonly browseEndpointContextSupportedConfigs?: {
        readonly browseEndpointContextMusicConfig?: {
          readonly pageType?: string;
        };
      };
    };
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function asRuns(node: unknown): TextRun[] {
  const runs = asRecord(node)?.runs;
  return Array.isArray(runs) ? (runs as TextRun[]) : [];
}

function joinRunsText(runs: readonly TextRun[]): string {
  return runs
    .map((r) => (typeof r.text === 'string' ? r.text : ''))
    .join('')
    .trim();
}

/**
 * Converte durações no formato MM:SS ou HH:MM:SS para milissegundos.
 */
export function parseDurationTextToMs(text: string): number {
  const parts = text
    .trim()
    .split(':')
    .map((part) => Number.parseInt(part, 10));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return 0;
  }
  const seconds = parts.reduce((acc, value) => acc * 60 + value, 0);
  return seconds * 1000;
}

/**
 * Converte contadores abreviados do YouTube Music (ex.: "395M views", "869K likes", "1.2B") em número.
 */
export function parseMetricCount(raw: string): number | undefined {
  const match = /([\d.,]+)\s*([KMB])?/i.exec(raw.trim());
  if (!match?.[1]) {
    return undefined;
  }

  let numericText = match[1];
  const suffix = match[2]?.toUpperCase();
  if (!suffix && /^\d{1,3}(?:,\d{3})+$/.test(numericText)) {
    numericText = numericText.replace(/,/g, '');
  } else {
    numericText = numericText.replace(/,/g, '.');
  }

  const base = Number.parseFloat(numericText);
  if (!Number.isFinite(base) || base < 0) {
    return undefined;
  }

  const multiplier =
    suffix === 'B' ? 1_000_000_000 : suffix === 'M' ? 1_000_000 : suffix === 'K' ? 1_000 : 1;
  return Math.round(base * multiplier);
}

function extractWatchEndpoint(chip: Record<string, unknown>): {
  readonly playlistId?: string;
  readonly params?: string;
} {
  const nav = asRecord(chip.navigationEndpoint);
  const queueUpdate = asRecord(nav?.queueUpdateCommand);
  const fetchContents = asRecord(queueUpdate?.fetchContentsCommand);
  const watch = asRecord(fetchContents?.watchEndpoint) ?? asRecord(nav?.watchEndpoint);
  return {
    playlistId: typeof watch?.playlistId === 'string' ? watch.playlistId : undefined,
    params: typeof watch?.params === 'string' ? watch.params : undefined,
  };
}

/**
 * Analisa o JSON retornado por /youtubei/v1/next (WEB_REMIX), extraindo faixas estruturadas,
 * métricas de engajamento (views/likes), álbum e chips dinâmicos de subgênero (RDATG/RDATg).
 */
export function parseInnerTubeNextResponse(
  payload: unknown,
  targetSource: TrackSource = 'ytmusic',
): InnerTubeRadioResult {
  const root = asRecord(payload);
  const contents = asRecord(root?.contents);
  const singleCol = asRecord(contents?.singleColumnMusicWatchNextResultsRenderer);
  const tabbed = asRecord(singleCol?.tabbedRenderer);
  const watchNext = asRecord(tabbed?.watchNextTabbedResultsRenderer);
  const tabs = Array.isArray(watchNext?.tabs) ? watchNext.tabs : [];

  let queueRenderer: Record<string, unknown> | undefined;
  for (const tab of tabs) {
    const tabRenderer = asRecord(asRecord(tab)?.tabRenderer);
    const candidateQueue = asRecord(asRecord(tabRenderer?.content)?.musicQueueRenderer);
    if (candidateQueue) {
      queueRenderer = candidateQueue;
      break;
    }
  }

  if (!queueRenderer) {
    return { items: [], genreChips: [] };
  }

  // Extrai chips de subgênero (prefixo RDATG para subgênero específico e RDATg para gênero amplo).
  const genreChips: InnerTubeGenreChip[] = [];
  const chipCloud = asRecord(asRecord(queueRenderer.subHeaderChipCloud)?.chipCloudRenderer);
  const rawChips = Array.isArray(chipCloud?.chips) ? chipCloud.chips : [];
  for (const entry of rawChips) {
    const chip = asRecord(asRecord(entry)?.chipCloudChipRenderer);
    if (!chip) continue;
    const label = joinRunsText(asRuns(chip.text));
    const ep = extractWatchEndpoint(chip);
    if (label && ep.playlistId && /^RDAT[gG]/.test(ep.playlistId)) {
      genreChips.push({
        label,
        playlistId: ep.playlistId,
        params: ep.params,
      });
    }
  }

  // Prioriza chips específicos (RDATG) antes dos amplos (RDATg).
  genreChips.sort((a, b) => {
    const aSpecific = a.playlistId.startsWith('RDATG') ? 0 : 1;
    const bSpecific = b.playlistId.startsWith('RDATG') ? 0 : 1;
    return aSpecific - bSpecific;
  });

  const panel = asRecord(asRecord(queueRenderer.content)?.playlistPanelRenderer);
  const panelContents = Array.isArray(panel?.contents) ? panel.contents : [];
  const prefix = targetSource === 'ytmusic' ? 'ytm' : 'yt';
  const baseUrl =
    targetSource === 'ytmusic'
      ? 'https://music.youtube.com/watch?v='
      : 'https://www.youtube.com/watch?v=';

  const items: InnerTubeRadioItem[] = [];
  let rank = 0;

  for (const entry of panelContents) {
    const renderer = asRecord(asRecord(entry)?.playlistPanelVideoRenderer);
    if (!renderer) continue;

    const videoId = typeof renderer.videoId === 'string' ? renderer.videoId.trim() : '';
    const title = joinRunsText(asRuns(renderer.title));
    if (!videoId || !title) continue;

    const shortRuns = asRuns(renderer.shortBylineText);
    const longRuns = asRuns(renderer.longBylineText);

    const artists: string[] = [];
    let albumId: string | undefined;
    let views: number | undefined;
    let likes: number | undefined;

    for (const run of longRuns) {
      const text = typeof run.text === 'string' ? run.text.trim() : '';
      if (!text || text === '•' || text === ',' || text === '&') continue;

      const browse = run.navigationEndpoint?.browseEndpoint;
      const pageType =
        browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;

      if (pageType === 'MUSIC_PAGE_TYPE_ARTIST') {
        artists.push(text);
        continue;
      }
      if (pageType === 'MUSIC_PAGE_TYPE_ALBUM' && browse?.browseId) {
        albumId = browse.browseId;
        continue;
      }
      if (/\bviews?\b/i.test(text)) {
        views = parseMetricCount(text);
        continue;
      }
      if (/\blikes?\b/i.test(text)) {
        likes = parseMetricCount(text);
      }
    }

    const shortArtist = joinRunsText(shortRuns);
    const artist =
      shortArtist || (artists.length > 0 ? artists.join(', ') : 'Artista Desconhecido');
    const durationText = joinRunsText(asRuns(renderer.lengthText));
    const durationMs = parseDurationTextToMs(durationText);
    const watchUrl = `${baseUrl}${videoId}`;

    items.push({
      track: {
        id: `${prefix}_${videoId}`,
        source: targetSource,
        title,
        artist,
        durationMs,
        locator: watchUrl,
        webpageUrl: watchUrl,
        requestedBy: 'Autoplay',
        albumId,
      },
      artists: artists.length > 0 ? artists : [artist],
      albumId,
      views,
      likes,
      rank,
    });
    rank += 1;
  }

  return { items, genreChips };
}

/**
 * Consulta o mix de rádio público do YouTube Music via InnerTube (WEB_REMIX) sem cookies ou API keys.
 */
export async function fetchYoutubeMusicRadio(
  videoId: string,
  options: FetchYoutubeMusicRadioOptions = {},
): Promise<InnerTubeRadioResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const targetSource = options.targetSource ?? 'ytmusic';
  const playlistId = options.playlistId ?? `RDAMVM${videoId}`;
  const params = options.params ?? 'wAEB';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = (): void => controller.abort();

  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const response = await fetchFn(INNERTUBE_NEXT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://music.youtube.com',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: '1.20250101.01.00',
            hl: 'en',
            gl: 'US',
          },
        },
        videoId,
        playlistId,
        params,
        isAudioOnly: true,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`InnerTube WEB_REMIX retornou HTTP ${response.status}`);
    }

    const payload: unknown = await response.json();
    return parseInnerTubeNextResponse(payload, targetSource);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
