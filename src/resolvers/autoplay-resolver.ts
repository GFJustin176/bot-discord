import { getEnvConfig } from '../config/env.js';
import {
  type AutoplayBlacklistCategory,
  type CompactTrack,
  type TrackSource,
  classifyAutoplayBlacklistCategory,
  stripVariantModifiersFromTitle,
} from '../queue/track.js';
import { streamProcessLines } from '../utils/process-runner.js';
import { parseYtDlpJsonLine, resolveSingleYoutubeTrack } from './youtube-resolver.js';
import {
  type InnerTubeRadioItem,
  type InnerTubeRadioResult,
  fetchYoutubeMusicRadio,
} from './ytmusic-innertube.js';

export interface AutoplayOptions {
  readonly limit?: number;
  readonly primeSeedTrack?: CompactTrack;
  readonly seedTracks?: readonly CompactTrack[];
  readonly currentAlbumId?: string;
  readonly excludeIds?: ReadonlySet<string>;
  readonly excludeKeys?: ReadonlySet<string>;
  readonly excludeArtists?: ReadonlySet<string>;
  readonly blacklist?: readonly AutoplayBlacklistCategory[];
  readonly signal?: AbortSignal;
  readonly resolveSeedTrack?: typeof resolveSingleYoutubeTrack;
  readonly radioFetcher?: typeof fetchYoutubeMusicRadio;
  readonly mixLineStreamFactory?: (
    mixUrl: string,
    signal?: AbortSignal,
  ) => AsyncGenerator<string, void, undefined>;
}

const DEFAULT_MIX_FETCH_END = 40;
const DEFAULT_RECOMMENDATIONS_LIMIT = 5;
const RRF_K = 15;
const RADIO_CACHE_MAX_ENTRIES = 32;
const RADIO_CACHE_TTL_MS = 30 * 60 * 1000;
const VIDEO_ID_CACHE_MAX_ENTRIES = 64;

const radioMixCache = new Map<
  string,
  { readonly expiresAt: number; readonly result: InnerTubeRadioResult }
>();
const resolvedVideoIdCache = new Map<string, string>();

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

/**
 * Extrai o videoId do YouTube a partir do identificador ou da URL da faixa.
 * Retorna undefined quando a faixa ainda exige busca textual (ex.: origem Spotify).
 */
export function extractVideoIdFromTrack(track: CompactTrack): string | undefined {
  if (track.source === 'spotify') {
    return undefined;
  }

  if (track.id.startsWith('yt_') || track.id.startsWith('ytm_')) {
    const rawId = track.id.slice(track.id.indexOf('_') + 1).trim();
    if (rawId.length > 0) {
      return rawId;
    }
  }

  const candidateUrl = track.webpageUrl ?? track.locator;
  const queryMatch = /[?&]v=([a-zA-Z0-9_-]{6,})/.exec(candidateUrl);
  if (queryMatch?.[1]) {
    return queryMatch[1];
  }

  const shortMatch = /youtu\.be\/([a-zA-Z0-9_-]{6,})/.exec(candidateUrl);
  return shortMatch?.[1];
}

function normalizeKeyText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanSongPart(raw: string): string {
  return normalizeKeyText(
    raw
      .replace(/^\s*\d+\.\s+/, '')
      .replace(/\s*\|.*$/, '')
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/\b(?:feat\.?|ft\.?|featuring|prod\.?|with)\b.*$/i, ' '),
  );
}

function cleanChannelArtist(raw: string): string {
  return normalizeKeyText(
    raw
      .replace(/\s*-\s*topic$/i, '')
      .replace(/vevo$/i, '')
      .replace(/\b(?:official|music|records|tv)\b/gi, ' '),
  );
}

function splitArtistAndTitle(track: Pick<CompactTrack, 'title' | 'artist'>): {
  readonly rawArtist: string;
  readonly artist: string;
  readonly title: string;
} {
  const rawTitle = track.title.replace(/^\s*\d+\.\s+/, '').trim();
  const dashMatch = /^(.+?)\s+[-–—]\s+(.+)$/.exec(rawTitle);

  if (dashMatch?.[1] && dashMatch[2]) {
    const left = cleanSongPart(dashMatch[1]);
    const right = cleanSongPart(dashMatch[2]);
    if (left && right) {
      return { rawArtist: dashMatch[1], artist: left, title: right };
    }
  }

  return {
    rawArtist: track.artist.replace(/\s*-\s*topic$/i, ''),
    artist: cleanChannelArtist(track.artist),
    title: cleanSongPart(rawTitle),
  };
}

/**
 * Extrai o artista principal normalizado da faixa (priorizando o prefixo "Artista - Música"
 * para ignorar canais de gravadora, letra ou clipe como 30PRAUM e Lyrical Lemonade).
 */
export function extractPrimaryArtistKey(track: Pick<CompactTrack, 'title' | 'artist'>): string {
  const { rawArtist, artist } = splitArtistAndTitle(track);
  const firstSegment = rawArtist.split(/[,&/]|(?:\s+(?:e|x|vs\.?|and|feat\.?|ft\.?)\s+)/i)[0];
  return (firstSegment ? cleanChannelArtist(firstSegment) : '') || artist;
}

/**
 * Normaliza título e artista para evitar recomendar versões duplicadas da mesma música
 * entre canais de gravadora/letra/clipe e áudios oficiais Topic.
 */
export function buildTrackDedupeKey(track: Pick<CompactTrack, 'title' | 'artist'>): string {
  const { artist, title } = splitArtistAndTitle(track);
  if (artist && title && !title.includes(artist)) {
    return `${artist} ${title}`.trim();
  }
  return title || artist;
}

/**
 * Calcula o limite inferior do intervalo de confiança de Wilson (z = 1.96)
 * combinado a um piso logarítmico de reproduções para priorizar faixas validadas
 * sem enviesar exclusivamente para mega-hits globais.
 */
export function computeEngagementScore(views?: number, likes?: number): number {
  if (!views || views <= 0) {
    return 0.45;
  }

  const popularityFloor = Math.min(1, Math.log10(views + 1) / 8.5);
  if (!likes || likes <= 0) {
    return 0.55 * popularityFloor + 0.15;
  }

  const n = Math.max(views, likes);
  const p = Math.min(1, likes / n);
  const z = 1.96;
  const z2 = z * z;
  const wilson =
    (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / (1 + z2 / n);

  const normalizedApproval = Math.min(1, Math.max(0, wilson) / 0.035);
  return 0.55 * normalizedApproval + 0.45 * popularityFloor;
}

/**
 * Avalia a afinidade de duração da faixa candidata para penalizar vinhetas (< 60s),
 * compilações longas (> 8 min) ou desvios extremos em relação às sementes.
 */
export function computeDurationScore(durationMs: number, referenceDurationMs: number): number {
  if (durationMs <= 0) {
    return 0.5;
  }
  if (durationMs < 60_000 || durationMs > 480_000) {
    return 0.1;
  }
  const ref = referenceDurationMs > 0 ? referenceDurationMs : 210_000;
  const diffRatio = Math.abs(durationMs - ref) / Math.max(ref, 120_000);
  return Math.max(0.2, 1 - diffRatio * 0.6);
}

function defaultMixLineStream(
  mixUrl: string,
  signal?: AbortSignal,
): AsyncGenerator<string, void, undefined> {
  const { ytdlpPath } = getEnvConfig();
  return streamProcessLines(
    ytdlpPath,
    [
      '--no-cookies',
      '--flat-playlist',
      '--dump-json',
      '--no-warnings',
      '--ignore-errors',
      '--playlist-end',
      String(DEFAULT_MIX_FETCH_END),
      mixUrl,
    ],
    { signal },
  );
}

interface CandidateFilterContext {
  readonly seenIds: Set<string>;
  readonly seenKeys: Set<string>;
  readonly avoidArtists: Set<string>;
  readonly activeBlacklist: Set<AutoplayBlacklistCategory>;
  readonly currentAlbumId?: string;
  readonly targetSource: TrackSource;
  readonly resolveSeed: typeof resolveSingleYoutubeTrack;
  readonly signal?: AbortSignal;
}

function isArtistAvoided(
  track: CompactTrack,
  avoidArtists: ReadonlySet<string>,
  extraArtists?: readonly string[],
): boolean {
  const primary = extractPrimaryArtistKey(track);
  if (primary && avoidArtists.has(primary)) {
    return true;
  }
  if (extraArtists) {
    for (const artist of extraArtists) {
      const normalized = cleanChannelArtist(artist);
      if (normalized && avoidArtists.has(normalized)) {
        return true;
      }
    }
  }
  const haystack = ` ${normalizeKeyText(track.title)} ${normalizeKeyText(track.artist)} `;
  for (const avoided of avoidArtists) {
    if (avoided.length >= 3 && haystack.includes(` ${avoided} `)) {
      return true;
    }
  }
  return false;
}

function isCandidateSeen(
  track: CompactTrack,
  seenIds: ReadonlySet<string>,
  seenKeys: ReadonlySet<string>,
): boolean {
  const vid = extractVideoIdFromTrack(track);
  const key = buildTrackDedupeKey(track);
  return (
    seenIds.has(track.id) ||
    Boolean(vid && (seenIds.has(`yt_${vid}`) || seenIds.has(`ytm_${vid}`))) ||
    (key.length > 0 && seenKeys.has(key))
  );
}

function markCandidateSeen(track: CompactTrack, seenIds: Set<string>, seenKeys: Set<string>): void {
  const vid = extractVideoIdFromTrack(track);
  const key = buildTrackDedupeKey(track);
  seenIds.add(track.id);
  if (vid) {
    seenIds.add(`yt_${vid}`);
    seenIds.add(`ytm_${vid}`);
  }
  if (key.length > 0) {
    seenKeys.add(key);
  }
}

async function applyBlacklistReplacement(
  candidate: CompactTrack,
  ctx: CandidateFilterContext,
): Promise<CompactTrack | undefined> {
  const blockedCategory =
    ctx.activeBlacklist.size > 0 ? classifyAutoplayBlacklistCategory(candidate.title) : undefined;
  if (!blockedCategory || !ctx.activeBlacklist.has(blockedCategory)) {
    return candidate;
  }

  const cleanTitle = stripVariantModifiersFromTitle(candidate.title);
  if (!cleanTitle) {
    return undefined;
  }

  const cleanArtist = candidate.artist.trim();
  const hasDistinctArtist =
    cleanArtist.length > 0 &&
    cleanArtist !== 'Artista Desconhecido' &&
    !cleanTitle.toLowerCase().includes(cleanArtist.toLowerCase());
  const normalQuery = hasDistinctArtist ? `${cleanArtist} - ${cleanTitle}` : cleanTitle;

  try {
    const resolvedNormal = await ctx.resolveSeed(
      normalQuery,
      ctx.targetSource,
      'Autoplay',
      ctx.signal,
    );
    const resolvedCategory = classifyAutoplayBlacklistCategory(resolvedNormal.title);
    if (resolvedCategory && ctx.activeBlacklist.has(resolvedCategory)) {
      return undefined;
    }
    const normalizedCandidate: CompactTrack = { ...resolvedNormal, requestedBy: 'Autoplay' };
    return isCandidateSeen(normalizedCandidate, ctx.seenIds, ctx.seenKeys)
      ? undefined
      : normalizedCandidate;
  } catch {
    return undefined;
  }
}

async function resolveVideoIdCached(
  track: CompactTrack,
  resolveSeed: typeof resolveSingleYoutubeTrack,
  useCache: boolean,
  signal?: AbortSignal,
): Promise<{ readonly videoId: string; readonly targetSource: TrackSource } | undefined> {
  const directId = extractVideoIdFromTrack(track);
  if (directId) {
    return {
      videoId: directId,
      targetSource: track.source === 'ytmusic' ? 'ytmusic' : 'youtube',
    };
  }

  if (useCache) {
    const cached = resolvedVideoIdCache.get(track.id);
    if (cached) {
      return { videoId: cached, targetSource: 'ytmusic' };
    }
  }

  const resolved = await resolveSeed(track.locator, 'ytmusic', 'Autoplay', signal);
  const resolvedId = extractVideoIdFromTrack(resolved);
  if (!resolvedId) {
    return undefined;
  }
  if (useCache) {
    setBoundedCache(resolvedVideoIdCache, track.id, resolvedId, VIDEO_ID_CACHE_MAX_ENTRIES);
  }
  return {
    videoId: resolvedId,
    targetSource: resolved.source === 'ytmusic' ? 'ytmusic' : 'youtube',
  };
}

async function fetchRadioWithCache(
  videoId: string,
  targetSource: TrackSource,
  radioFetcher: typeof fetchYoutubeMusicRadio,
  useCache: boolean,
  opts: { readonly playlistId?: string; readonly params?: string; readonly signal?: AbortSignal },
): Promise<InnerTubeRadioResult> {
  const playlistId = opts.playlistId ?? `RDAMVM${videoId}`;
  const cacheKey = `${targetSource}:${playlistId}`;
  const now = Date.now();

  if (useCache) {
    const cached = radioMixCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
  }

  const result = await radioFetcher(videoId, {
    playlistId,
    params: opts.params,
    targetSource,
    signal: opts.signal,
  });

  if (useCache && result.items.length > 0) {
    setBoundedCache(
      radioMixCache,
      cacheKey,
      { expiresAt: now + RADIO_CACHE_TTL_MS, result },
      RADIO_CACHE_MAX_ENTRIES,
    );
  }

  return result;
}

interface AnchorQuery {
  readonly track: CompactTrack;
  readonly weight: number;
  readonly isPrime: boolean;
}

function selectAnchorTracks(
  seedTrack: CompactTrack,
  primeSeedTrack?: CompactTrack,
  seedTracks?: readonly CompactTrack[],
): AnchorQuery[] {
  const anchors: AnchorQuery[] = [];
  const usedIds = new Set<string>();

  const hasDistinctPrime = Boolean(primeSeedTrack && primeSeedTrack.id !== seedTrack.id);
  if (hasDistinctPrime && primeSeedTrack) {
    anchors.push({ track: primeSeedTrack, weight: 0.4, isPrime: true });
    usedIds.add(primeSeedTrack.id);
    anchors.push({ track: seedTrack, weight: 0.35, isPrime: false });
    usedIds.add(seedTrack.id);
  } else {
    anchors.push({ track: seedTrack, weight: 0.6, isPrime: true });
    usedIds.add(seedTrack.id);
  }

  if (seedTracks && seedTracks.length > 0) {
    for (let i = seedTracks.length - 1; i >= 0; i -= 1) {
      const candidate = seedTracks[i];
      if (!candidate || usedIds.has(candidate.id)) {
        continue;
      }
      anchors.push({ track: candidate, weight: 0.25, isPrime: false });
      usedIds.add(candidate.id);
      if (anchors.length >= 3) {
        break;
      }
    }
  }

  return anchors;
}

function computeReferenceDurationMs(tracks: readonly CompactTrack[]): number {
  const durations = tracks
    .map((t) => t.durationMs)
    .filter((d) => Number.isFinite(d) && d >= 60_000 && d <= 480_000)
    .sort((a, b) => a - b);
  if (durations.length === 0) {
    return 210_000;
  }
  return durations[Math.floor(durations.length / 2)] ?? 210_000;
}

async function fetchViaMultiSeedInnerTube(
  seedTrack: CompactTrack,
  limit: number,
  options: AutoplayOptions,
  ctx: CandidateFilterContext,
): Promise<CompactTrack[]> {
  const radioFetcher = options.radioFetcher ?? fetchYoutubeMusicRadio;
  const useCache = !options.radioFetcher && !options.resolveSeedTrack;
  const rawAnchors = selectAnchorTracks(seedTrack, options.primeSeedTrack, options.seedTracks);

  // Resolve videoIds das âncoras selecionadas (em paralelo, com cache para Spotify).
  const resolvedAnchors = (
    await Promise.all(
      rawAnchors.map(async (anchor) => {
        try {
          const resolved = await resolveVideoIdCached(
            anchor.track,
            ctx.resolveSeed,
            useCache,
            options.signal,
          );
          return resolved ? { ...anchor, videoId: resolved.videoId } : undefined;
        } catch {
          return undefined;
        }
      }),
    )
  ).filter((item): item is AnchorQuery & { readonly videoId: string } => item !== undefined);

  // Deduplica âncoras que apontam para o mesmo videoId.
  const uniqueAnchors: Array<AnchorQuery & { readonly videoId: string }> = [];
  const seenAnchorVids = new Set<string>();
  for (const anchor of resolvedAnchors) {
    if (seenAnchorVids.has(anchor.videoId)) continue;
    seenAnchorVids.add(anchor.videoId);
    uniqueAnchors.push(anchor);
  }

  if (uniqueAnchors.length === 0) {
    return [];
  }

  interface WeightedRadio {
    readonly weight: number;
    readonly result: InnerTubeRadioResult;
    readonly isPrime: boolean;
    readonly videoId: string;
  }

  const fetchedRadios = (
    await Promise.all(
      uniqueAnchors.map(async (anchor): Promise<WeightedRadio | undefined> => {
        try {
          const result = await fetchRadioWithCache(
            anchor.videoId,
            ctx.targetSource,
            radioFetcher,
            useCache,
            { signal: options.signal },
          );
          return result.items.length > 0
            ? { weight: anchor.weight, result, isPrime: anchor.isPrime, videoId: anchor.videoId }
            : undefined;
        } catch {
          return undefined;
        }
      }),
    )
  ).filter((entry): entry is WeightedRadio => entry !== undefined);

  if (fetchedRadios.length === 0) {
    return [];
  }

  // Ancoragem de subgênero: quando há menos de 3 âncoras de faixa, consulta o chip de gênero da primeSeed.
  const primeRadio = fetchedRadios.find((r) => r.isPrime) ?? fetchedRadios[0];
  const topGenreChip = primeRadio?.result.genreChips[0];
  if (fetchedRadios.length < 3 && primeRadio && topGenreChip) {
    try {
      const genreResult = await fetchRadioWithCache(
        primeRadio.videoId,
        ctx.targetSource,
        radioFetcher,
        useCache,
        {
          playlistId: topGenreChip.playlistId,
          params: topGenreChip.params,
          signal: options.signal,
        },
      );
      if (genreResult.items.length > 0) {
        fetchedRadios.push({
          weight: 0.3,
          result: genreResult,
          isPrime: false,
          videoId: primeRadio.videoId,
        });
      }
    } catch {
      // Falha no chip de gênero não impede o ranking com os mixes já obtidos.
    }
  }

  interface AggregatedCandidate {
    bestItem: InnerTubeRadioItem;
    readonly matchedAnchors: Set<number>;
    rrfSum: number;
  }

  const aggregated = new Map<string, AggregatedCandidate>();
  let totalWeight = 0;

  for (let anchorIdx = 0; anchorIdx < fetchedRadios.length; anchorIdx += 1) {
    const entry = fetchedRadios[anchorIdx];
    if (!entry) continue;
    totalWeight += entry.weight;

    for (const item of entry.result.items) {
      if (isCandidateSeen(item.track, ctx.seenIds, ctx.seenKeys)) {
        continue;
      }
      const canonicalKey = buildTrackDedupeKey(item.track) || item.track.id;
      const rrfDelta = entry.weight / (RRF_K + item.rank);
      const existing = aggregated.get(canonicalKey);

      if (!existing) {
        aggregated.set(canonicalKey, {
          bestItem: item,
          matchedAnchors: new Set([anchorIdx]),
          rrfSum: rrfDelta,
        });
      } else {
        existing.matchedAnchors.add(anchorIdx);
        existing.rrfSum += rrfDelta;
        const currentScore = computeEngagementScore(
          existing.bestItem.views,
          existing.bestItem.likes,
        );
        const incomingScore = computeEngagementScore(item.views, item.likes);
        if (incomingScore > currentScore || (!existing.bestItem.albumId && item.albumId)) {
          existing.bestItem = item;
        }
      }
    }
  }

  const referenceDurationMs = computeReferenceDurationMs(uniqueAnchors.map((a) => a.track));
  const maxRrf = Math.max(totalWeight / RRF_K, 1e-6);
  const totalAnchors = fetchedRadios.length;

  const ranked = Array.from(aggregated.values())
    .map((entry) => {
      const jaccard = entry.matchedAnchors.size / totalAnchors;
      const normalizedRrf = Math.min(1, entry.rrfSum / maxRrf);
      const engagement = computeEngagementScore(entry.bestItem.views, entry.bestItem.likes);
      const durationScore = computeDurationScore(
        entry.bestItem.track.durationMs,
        referenceDurationMs,
      );
      const score = 0.4 * jaccard + 0.3 * normalizedRrf + 0.2 * engagement + 0.1 * durationScore;
      return { item: entry.bestItem, score };
    })
    .sort((a, b) => b.score - a.score);

  const recommendations: CompactTrack[] = [];
  const fallbackCandidates: InnerTubeRadioItem[] = [];

  for (const { item } of ranked) {
    if (options.signal?.aborted) {
      break;
    }
    if (isCandidateSeen(item.track, ctx.seenIds, ctx.seenKeys)) {
      continue;
    }

    const sameAlbum = Boolean(ctx.currentAlbumId && item.albumId === ctx.currentAlbumId);
    const avoidedArtist = isArtistAvoided(item.track, ctx.avoidArtists, item.artists);
    if (sameAlbum || avoidedArtist) {
      if (fallbackCandidates.length < limit * 3) {
        fallbackCandidates.push(item);
      }
      continue;
    }

    const finalCandidate = await applyBlacklistReplacement(item.track, ctx);
    if (!finalCandidate || isCandidateSeen(finalCandidate, ctx.seenIds, ctx.seenKeys)) {
      continue;
    }

    markCandidateSeen(finalCandidate, ctx.seenIds, ctx.seenKeys);
    if (isArtistAvoided(finalCandidate, ctx.avoidArtists)) {
      if (fallbackCandidates.length < limit * 3) {
        fallbackCandidates.push({ ...item, track: finalCandidate });
      }
      continue;
    }

    const finalArtist = extractPrimaryArtistKey(finalCandidate);
    if (finalArtist) {
      ctx.avoidArtists.add(finalArtist);
    }
    recommendations.push(finalCandidate);
    if (recommendations.length >= limit) {
      break;
    }
  }

  for (const fallback of fallbackCandidates) {
    if (recommendations.length >= limit || options.signal?.aborted) {
      break;
    }
    if (isCandidateSeen(fallback.track, ctx.seenIds, ctx.seenKeys)) {
      continue;
    }
    const finalCandidate = await applyBlacklistReplacement(fallback.track, ctx);
    if (!finalCandidate || isCandidateSeen(finalCandidate, ctx.seenIds, ctx.seenKeys)) {
      continue;
    }
    markCandidateSeen(finalCandidate, ctx.seenIds, ctx.seenKeys);
    recommendations.push(finalCandidate);
  }

  return recommendations;
}

async function fetchViaYtDlpFallback(
  videoId: string,
  limit: number,
  options: AutoplayOptions,
  ctx: CandidateFilterContext,
): Promise<CompactTrack[]> {
  const createMixStream = options.mixLineStreamFactory ?? defaultMixLineStream;
  const mixUrl = `https://www.youtube.com/watch?v=${videoId}&list=RD${videoId}`;

  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const recommendations: CompactTrack[] = [];
  const fallbackCandidates: CompactTrack[] = [];
  const stream = createMixStream(
    mixUrl,
    options.mixLineStreamFactory ? options.signal : controller.signal,
  );

  try {
    for await (const line of stream) {
      if (controller.signal.aborted) {
        break;
      }

      const candidate = parseYtDlpJsonLine(line, ctx.targetSource, 'Autoplay');
      if (!candidate || isCandidateSeen(candidate, ctx.seenIds, ctx.seenKeys)) {
        continue;
      }

      if (isArtistAvoided(candidate, ctx.avoidArtists) && fallbackCandidates.length >= limit) {
        continue;
      }

      const finalCandidate = await applyBlacklistReplacement(candidate, ctx);
      if (!finalCandidate || isCandidateSeen(finalCandidate, ctx.seenIds, ctx.seenKeys)) {
        continue;
      }

      markCandidateSeen(finalCandidate, ctx.seenIds, ctx.seenKeys);
      if (isArtistAvoided(finalCandidate, ctx.avoidArtists)) {
        if (fallbackCandidates.length < limit) {
          fallbackCandidates.push(finalCandidate);
        }
        continue;
      }

      const finalArtist = extractPrimaryArtistKey(finalCandidate);
      if (finalArtist) {
        ctx.avoidArtists.add(finalArtist);
      }
      recommendations.push(finalCandidate);
      if (recommendations.length >= limit) {
        controller.abort();
        break;
      }
    }
  } finally {
    controller.abort();
    options.signal?.removeEventListener('abort', onExternalAbort);
  }

  for (const fallback of fallbackCandidates) {
    if (recommendations.length >= limit) {
      break;
    }
    recommendations.push(fallback);
  }

  return recommendations;
}

/**
 * Gera recomendações multi-semente no padrão do Rythm.fm (co-ocorrência Jaccard,
 * RRF, Wilson Score e ancoragem de subgênero via InnerTube WEB_REMIX) com fallback para yt-dlp.
 */
export async function fetchAutoplayRecommendations(
  seedTrack: CompactTrack,
  options: AutoplayOptions = {},
): Promise<CompactTrack[]> {
  const limit = Math.max(1, options.limit ?? DEFAULT_RECOMMENDATIONS_LIMIT);
  const resolveSeed = options.resolveSeedTrack ?? resolveSingleYoutubeTrack;
  const useCache = !options.radioFetcher && !options.resolveSeedTrack;

  const resolvedPrimary = await resolveVideoIdCached(
    seedTrack,
    resolveSeed,
    useCache,
    options.signal,
  );
  if (!resolvedPrimary) {
    return [];
  }

  const seenIds = new Set<string>(options.excludeIds);
  const seenKeys = new Set<string>(options.excludeKeys);
  const avoidArtists = new Set<string>(options.excludeArtists);

  // Impede que a faixa-semente atual seja reenfileirada logo em seguida.
  seenIds.add(seedTrack.id);
  seenIds.add(`yt_${resolvedPrimary.videoId}`);
  seenIds.add(`ytm_${resolvedPrimary.videoId}`);
  seenKeys.add(buildTrackDedupeKey(seedTrack));

  const seedArtist = extractPrimaryArtistKey(seedTrack);
  if (seedArtist) {
    avoidArtists.add(seedArtist);
  }

  const ctx: CandidateFilterContext = {
    seenIds,
    seenKeys,
    avoidArtists,
    activeBlacklist: new Set(options.blacklist ?? []),
    currentAlbumId: options.currentAlbumId ?? seedTrack.albumId,
    targetSource: resolvedPrimary.targetSource,
    resolveSeed,
    signal: options.signal,
  };

  // Mantém o fluxo yt-dlp direto quando um stream mock é injetado sem radioFetcher.
  if (options.mixLineStreamFactory && !options.radioFetcher) {
    return fetchViaYtDlpFallback(resolvedPrimary.videoId, limit, options, ctx);
  }

  const innerTubeResults = await fetchViaMultiSeedInnerTube(seedTrack, limit, options, ctx);
  if (innerTubeResults.length > 0 || options.signal?.aborted) {
    return innerTubeResults;
  }

  // Fallback automático para yt-dlp caso o endpoint público WEB_REMIX não retorne candidatos.
  return fetchViaYtDlpFallback(resolvedPrimary.videoId, limit, options, ctx);
}
