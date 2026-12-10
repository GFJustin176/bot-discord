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

export interface AutoplayOptions {
  readonly limit?: number;
  readonly excludeIds?: ReadonlySet<string>;
  readonly excludeKeys?: ReadonlySet<string>;
  readonly excludeArtists?: ReadonlySet<string>;
  readonly blacklist?: readonly AutoplayBlacklistCategory[];
  readonly signal?: AbortSignal;
  readonly resolveSeedTrack?: typeof resolveSingleYoutubeTrack;
  readonly mixLineStreamFactory?: (
    mixUrl: string,
    signal?: AbortSignal,
  ) => AsyncGenerator<string, void, undefined>;
}

const DEFAULT_MIX_FETCH_END = 40;
const DEFAULT_RECOMMENDATIONS_LIMIT = 5;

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

/**
 * Gera recomendações contínuas baseadas no estilo da faixa-semente utilizando o
 * YouTube Radio Mix (list=RD<videoId>) via yt-dlp e filtrando duplicatas da sessão.
 */
export async function fetchAutoplayRecommendations(
  seedTrack: CompactTrack,
  options: AutoplayOptions = {},
): Promise<CompactTrack[]> {
  const limit = Math.max(1, options.limit ?? DEFAULT_RECOMMENDATIONS_LIMIT);
  const resolveSeed = options.resolveSeedTrack ?? resolveSingleYoutubeTrack;
  const createMixStream = options.mixLineStreamFactory ?? defaultMixLineStream;

  let videoId = extractVideoIdFromTrack(seedTrack);
  let targetSource: TrackSource = seedTrack.source === 'ytmusic' ? 'ytmusic' : 'youtube';

  if (!videoId) {
    const resolved = await resolveSeed(seedTrack.locator, 'ytmusic', 'Autoplay', options.signal);
    videoId = extractVideoIdFromTrack(resolved);
    targetSource = resolved.source === 'ytmusic' ? 'ytmusic' : 'youtube';
  }

  if (!videoId) {
    return [];
  }

  const mixUrl = `https://www.youtube.com/watch?v=${videoId}&list=RD${videoId}`;
  const seenIds = new Set<string>(options.excludeIds);
  const seenKeys = new Set<string>(options.excludeKeys);

  // Impede que a própria música-semente seja reenfileirada logo em seguida.
  seenIds.add(seedTrack.id);
  seenIds.add(`yt_${videoId}`);
  seenIds.add(`ytm_${videoId}`);
  seenKeys.add(buildTrackDedupeKey(seedTrack));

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
  const activeBlacklist = new Set(options.blacklist ?? []);
  const avoidArtists = new Set<string>(options.excludeArtists);
  const seedArtist = extractPrimaryArtistKey(seedTrack);
  if (seedArtist) {
    avoidArtists.add(seedArtist);
  }

  const isArtistAvoided = (track: CompactTrack): boolean => {
    const primary = extractPrimaryArtistKey(track);
    if (primary && avoidArtists.has(primary)) {
      return true;
    }
    const haystack = ` ${normalizeKeyText(track.title)} ${normalizeKeyText(track.artist)} `;
    for (const avoided of avoidArtists) {
      if (avoided.length >= 3 && haystack.includes(` ${avoided} `)) {
        return true;
      }
    }
    return false;
  };

  const isCandidateSeen = (track: CompactTrack): boolean => {
    const vid = extractVideoIdFromTrack(track);
    const key = buildTrackDedupeKey(track);
    return (
      seenIds.has(track.id) ||
      Boolean(vid && (seenIds.has(`yt_${vid}`) || seenIds.has(`ytm_${vid}`))) ||
      (key.length > 0 && seenKeys.has(key))
    );
  };

  const markCandidateSeen = (track: CompactTrack): void => {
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
  };

  const stream = createMixStream(
    mixUrl,
    options.mixLineStreamFactory ? options.signal : controller.signal,
  );

  try {
    for await (const line of stream) {
      if (controller.signal.aborted) {
        break;
      }

      const candidate = parseYtDlpJsonLine(line, targetSource, 'Autoplay');
      if (!candidate || isCandidateSeen(candidate)) {
        continue;
      }

      if (isArtistAvoided(candidate) && fallbackCandidates.length >= limit) {
        continue;
      }

      let finalCandidate = candidate;
      const blockedCategory =
        activeBlacklist.size > 0 ? classifyAutoplayBlacklistCategory(candidate.title) : undefined;
      if (blockedCategory && activeBlacklist.has(blockedCategory)) {
        const cleanTitle = stripVariantModifiersFromTitle(candidate.title);
        if (!cleanTitle) {
          continue;
        }
        const cleanArtist = candidate.artist.trim();
        const hasDistinctArtist =
          cleanArtist.length > 0 &&
          cleanArtist !== 'Artista Desconhecido' &&
          !cleanTitle.toLowerCase().includes(cleanArtist.toLowerCase());
        const normalQuery = hasDistinctArtist ? `${cleanArtist} - ${cleanTitle}` : cleanTitle;

        try {
          const resolvedNormal = await resolveSeed(
            normalQuery,
            targetSource,
            'Autoplay',
            options.signal,
          );
          const resolvedCategory = classifyAutoplayBlacklistCategory(resolvedNormal.title);
          if (resolvedCategory && activeBlacklist.has(resolvedCategory)) {
            continue;
          }
          finalCandidate = { ...resolvedNormal, requestedBy: 'Autoplay' };
        } catch {
          continue;
        }

        if (isCandidateSeen(finalCandidate)) {
          continue;
        }
      }

      markCandidateSeen(finalCandidate);
      const finalArtist = extractPrimaryArtistKey(finalCandidate);

      if (isArtistAvoided(finalCandidate)) {
        if (fallbackCandidates.length < limit) {
          fallbackCandidates.push(finalCandidate);
        }
        continue;
      }

      if (finalArtist) {
        avoidArtists.add(finalArtist);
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
