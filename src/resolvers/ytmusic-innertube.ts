import {
  type CompactTrack,
  type TrackSource,
  buildVariantMatchRules,
  matchesVariantRules,
} from '../queue/track.js';

const INNERTUBE_NEXT_URL = 'https://music.youtube.com/youtubei/v1/next?prettyPrint=false';
const INNERTUBE_SEARCH_URL = 'https://music.youtube.com/youtubei/v1/search?prettyPrint=false';
const INNERTUBE_SONGS_SEARCH_PARAMS = 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D';
const DEFAULT_TIMEOUT_MS = 4_000;
const INNERTUBE_HEADERS = {
  'Content-Type': 'application/json',
  Origin: 'https://music.youtube.com',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
} as const;
const INNERTUBE_CLIENT_CONTEXT = {
  client: {
    clientName: 'WEB_REMIX',
    clientVersion: '1.20250101.01.00',
    hl: 'en',
    gl: 'US',
  },
} as const;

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
      headers: INNERTUBE_HEADERS,
      body: JSON.stringify({
        context: INNERTUBE_CLIENT_CONTEXT,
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

export interface SearchYoutubeMusicOptions {
  readonly targetSource?: TrackSource;
  readonly requestedBy?: string;
  readonly songsOnly?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

const DURATION_TOKEN_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const SEARCH_TYPE_LABELS = new Set(['song', 'video', 'single', 'ep', 'album', 'artist']);

function parseSearchSubtitleRuns(runs: readonly TextRun[]): {
  readonly artist: string;
  readonly durationMs: number;
  readonly albumId?: string;
} {
  const taggedArtists: string[] = [];
  const fallbackSegments: string[] = [];
  let durationMs = 0;
  let albumId: string | undefined;

  for (const run of runs) {
    const text = typeof run.text === 'string' ? run.text.trim() : '';
    if (!text || text === '•' || text === ',' || text === '&') continue;

    if (DURATION_TOKEN_RE.test(text)) {
      durationMs = parseDurationTextToMs(text);
      continue;
    }

    if (SEARCH_TYPE_LABELS.has(text.toLowerCase())) {
      continue;
    }

    const browse = run.navigationEndpoint?.browseEndpoint;
    const pageType =
      browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;

    if (pageType === 'MUSIC_PAGE_TYPE_ARTIST' || pageType === 'MUSIC_PAGE_TYPE_USER_CHANNEL') {
      taggedArtists.push(text);
      continue;
    }
    if (pageType === 'MUSIC_PAGE_TYPE_ALBUM' && browse?.browseId) {
      albumId = browse.browseId;
      continue;
    }
    if (!/\b(?:views?|plays?|likes?|subscribers?|monthly)\b/i.test(text)) {
      fallbackSegments.push(text);
    }
  }

  const artist =
    taggedArtists.length > 0
      ? taggedArtists.join(', ')
      : (fallbackSegments[0] ?? 'Artista Desconhecido');

  return { artist, durationMs, albumId };
}

function buildSearchCompactTrack(
  videoId: string,
  title: string,
  artist: string,
  durationMs: number,
  targetSource: TrackSource,
  requestedBy?: string,
  albumId?: string,
): CompactTrack {
  const prefix = targetSource === 'ytmusic' ? 'ytm' : 'yt';
  const baseUrl =
    targetSource === 'ytmusic'
      ? 'https://music.youtube.com/watch?v='
      : 'https://www.youtube.com/watch?v=';
  const watchUrl = `${baseUrl}${videoId}`;

  return {
    id: `${prefix}_${videoId}`,
    source: targetSource,
    title,
    artist,
    durationMs,
    locator: watchUrl,
    webpageUrl: watchUrl,
    requestedBy,
    albumId,
  };
}

function parseResponsiveListItem(
  renderer: Record<string, unknown>,
  targetSource: TrackSource,
  requestedBy?: string,
): CompactTrack | undefined {
  const flexColumns = Array.isArray(renderer.flexColumns) ? renderer.flexColumns : [];
  const col0Runs = asRuns(
    asRecord(asRecord(flexColumns[0])?.musicResponsiveListItemFlexColumnRenderer)?.text,
  );
  const col1Runs = asRuns(
    asRecord(asRecord(flexColumns[1])?.musicResponsiveListItemFlexColumnRenderer)?.text,
  );

  const overlayPlay = asRecord(
    asRecord(asRecord(renderer.overlay)?.musicItemThumbnailOverlayRenderer)?.content,
  )?.musicPlayButtonRenderer;
  const overlayVid = asRecord(
    asRecord(asRecord(overlayPlay)?.playNavigationEndpoint)?.watchEndpoint,
  )?.videoId;
  const col0Vid = asRecord(
    asRecord(col0Runs[0]?.navigationEndpoint as unknown)?.watchEndpoint,
  )?.videoId;
  const itemDataVid = asRecord(renderer.playlistItemData)?.videoId;

  const rawVid = itemDataVid ?? overlayVid ?? col0Vid;
  const videoId = typeof rawVid === 'string' ? rawVid.trim() : '';
  const title = joinRunsText(col0Runs);
  if (!videoId || !title) {
    return undefined;
  }

  const { artist, durationMs, albumId } = parseSearchSubtitleRuns(col1Runs);
  return buildSearchCompactTrack(
    videoId,
    title,
    artist,
    durationMs,
    targetSource,
    requestedBy,
    albumId,
  );
}

/**
 * Analisa o JSON retornado por /youtubei/v1/search (WEB_REMIX), extraindo faixas
 * de cards de topo (musicCardShelfRenderer), prateleiras (musicShelfRenderer) e itens diretos.
 */
export function parseInnerTubeSearchResponse(
  payload: unknown,
  targetSource: TrackSource = 'ytmusic',
  requestedBy?: string,
): CompactTrack[] {
  const root = asRecord(payload);
  const tabbed = asRecord(asRecord(root?.contents)?.tabbedSearchResultsRenderer);
  const tabs = Array.isArray(tabbed?.tabs) ? tabbed.tabs : [];
  const firstTab = asRecord(asRecord(tabs[0])?.tabRenderer);
  const sectionList = asRecord(asRecord(firstTab?.content)?.sectionListRenderer);
  const sections = Array.isArray(sectionList?.contents) ? sectionList.contents : [];

  const tracks: CompactTrack[] = [];
  const seenVideoIds = new Set<string>();

  const pushUnique = (track: CompactTrack | undefined): void => {
    if (!track) return;
    const vid = track.id.slice(track.id.indexOf('_') + 1);
    if (!vid || seenVideoIds.has(vid)) return;
    seenVideoIds.add(vid);
    tracks.push(track);
  };

  const collectShelfItems = (contents: unknown): void => {
    if (!Array.isArray(contents)) return;
    for (const entry of contents) {
      const record = asRecord(entry);
      const listItem = asRecord(record?.musicResponsiveListItemRenderer);
      if (listItem) {
        pushUnique(parseResponsiveListItem(listItem, targetSource, requestedBy));
        continue;
      }
      const nestedShelf = asRecord(record?.musicShelfRenderer);
      if (nestedShelf) {
        collectShelfItems(nestedShelf.contents);
      }
    }
  };

  for (const section of sections) {
    const rec = asRecord(section);
    if (!rec) continue;

    const card = asRecord(rec.musicCardShelfRenderer);
    if (card) {
      const titleRuns = asRuns(card.title);
      const title = joinRunsText(titleRuns);
      const navVid = asRecord(
        asRecord(titleRuns[0]?.navigationEndpoint as unknown)?.watchEndpoint,
      )?.videoId;
      const tapVid = asRecord(asRecord(card.onTap)?.watchEndpoint)?.videoId;
      const rawVid = navVid ?? tapVid;
      const videoId = typeof rawVid === 'string' ? rawVid.trim() : '';
      if (videoId && title) {
        const { artist, durationMs, albumId } = parseSearchSubtitleRuns(asRuns(card.subtitle));
        pushUnique(
          buildSearchCompactTrack(
            videoId,
            title,
            artist,
            durationMs,
            targetSource,
            requestedBy,
            albumId,
          ),
        );
      }
      collectShelfItems(card.contents);
      continue;
    }

    const shelf = asRecord(rec.musicShelfRenderer);
    if (shelf) {
      collectShelfItems(shelf.contents);
      continue;
    }

    const itemSection = asRecord(rec.itemSectionRenderer);
    if (itemSection) {
      collectShelfItems(itemSection.contents);
    }
  }

  return tracks;
}

/**
 * Seleciona o candidato mais compatível respeitando regras de variante (slowed/sped up/normal)
 * e, quando informada, tolerância de duração em segundos.
 */
export function selectBestInnerTubeCandidate(
  candidates: readonly CompactTrack[],
  matchTitle: string,
  expectedDurationMs = 0,
  toleranceSec = 25,
  allowUnmatchedFallback = false,
): CompactTrack | undefined {
  if (candidates.length === 0) {
    return undefined;
  }

  const rules = buildVariantMatchRules(matchTitle);
  const variantMatches = candidates.filter((c) => matchesVariantRules(c.title, rules));

  if (expectedDurationMs > 0) {
    const expectedSec = Math.round(expectedDurationMs / 1000);
    const minSec = Math.max(1, expectedSec - toleranceSec);
    const maxSec = expectedSec + toleranceSec;

    const exactDurationMatch = variantMatches.find((c) => {
      if (c.durationMs <= 0) return false;
      const sec = Math.round(c.durationMs / 1000);
      return sec >= minSec && sec <= maxSec;
    });
    if (exactDurationMatch) {
      return exactDurationMatch;
    }

    const unknownDurationMatch = variantMatches.find((c) => c.durationMs <= 0);
    if (unknownDurationMatch) {
      return unknownDurationMatch;
    }
  }

  if (variantMatches.length > 0) {
    return variantMatches[0];
  }

  return allowUnmatchedFallback ? candidates[0] : undefined;
}

/**
 * Executa busca textual rápida no YouTube Music via InnerTube (WEB_REMIX) sem subprocessos.
 */
export async function searchYoutubeMusic(
  query: string,
  options: SearchYoutubeMusicOptions = {},
): Promise<CompactTrack[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const targetSource = options.targetSource ?? 'ytmusic';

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
    const body: Record<string, unknown> = {
      context: INNERTUBE_CLIENT_CONTEXT,
      query: trimmed,
    };
    if (options.songsOnly !== false) {
      body.params = INNERTUBE_SONGS_SEARCH_PARAMS;
    }

    const response = await fetchFn(INNERTUBE_SEARCH_URL, {
      method: 'POST',
      headers: INNERTUBE_HEADERS,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`InnerTube WEB_REMIX search retornou HTTP ${response.status}`);
    }

    const payload: unknown = await response.json();
    return parseInnerTubeSearchResponse(payload, targetSource, options.requestedBy);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
