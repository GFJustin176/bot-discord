import { getEnvConfig } from '../config/env.js';
import {
  type CompactTrack,
  type TrackSource,
  buildVariantMatchRules,
  matchesVariantRules,
} from '../queue/track.js';
import {
  runProcessToBuffer,
  runYtDlpWithCookiePriority,
  streamProcessLines,
} from '../utils/process-runner.js';
import { searchYoutubeMusic, selectBestInnerTubeCandidate } from './ytmusic-innertube.js';

interface YtDlpJsonItem {
  readonly id?: string;
  readonly url?: string;
  readonly webpage_url?: string;
  readonly title?: string;
  readonly uploader?: string;
  readonly channel?: string;
  readonly artist?: string;
  readonly duration?: number;
}

/**
 * Converte uma linha JSON emitida pelo yt-dlp (--dump-json) em um CompactTrack leve.
 * Ignora vídeos privados, deletados ou indisponíveis.
 */
export function parseYtDlpJsonLine(
  jsonLine: string,
  source: TrackSource,
  requestedBy?: string,
): CompactTrack | undefined {
  try {
    const parsed = JSON.parse(jsonLine) as YtDlpJsonItem;
    const videoId = parsed.id?.trim();
    const title = parsed.title?.trim();

    if (!videoId || !title || title === '[Private video]' || title === '[Deleted video]') {
      return undefined;
    }

    const artist =
      parsed.artist?.trim() ||
      parsed.uploader?.trim() ||
      parsed.channel?.trim() ||
      'Artista Desconhecido';
    const durationSec =
      typeof parsed.duration === 'number' && Number.isFinite(parsed.duration) ? parsed.duration : 0;

    const baseHost = source === 'ytmusic' ? 'https://music.youtube.com' : 'https://www.youtube.com';
    const locator =
      parsed.webpage_url?.trim() ||
      (parsed.url?.startsWith('http') ? parsed.url.trim() : `${baseHost}/watch?v=${videoId}`);

    const prefix = source === 'ytmusic' ? 'ytm' : 'yt';
    return {
      id: `${prefix}_${videoId}`,
      source,
      title,
      artist,
      durationMs: Math.round(durationSec * 1000),
      locator,
      webpageUrl: locator,
      requestedBy,
    };
  } catch {
    return undefined;
  }
}

/**
 * Agrupa o stream de linhas NDJSON do yt-dlp de forma que a 1ª música válida seja emitida imediatamente
 * (lote de 1 item para reprodução instantânea) e o restante em lotes de batchSize até maxTracks.
 */
export async function* chunkPlaylistStream(
  lineGenerator: AsyncGenerator<string, void, undefined>,
  source: TrackSource,
  requestedBy?: string,
  maxTracks = 25_000,
  batchSize = 100,
): AsyncGenerator<CompactTrack[], void, undefined> {
  let emittedCount = 0;
  let currentBatch: CompactTrack[] = [];
  let firstTrackEmitted = false;

  for await (const line of lineGenerator) {
    if (emittedCount >= maxTracks) {
      break;
    }

    const track = parseYtDlpJsonLine(line, source, requestedBy);
    if (!track) {
      continue;
    }

    emittedCount += 1;

    if (!firstTrackEmitted) {
      firstTrackEmitted = true;
      yield [track];
      continue;
    }

    currentBatch.push(track);
    if (currentBatch.length >= batchSize) {
      yield currentBatch;
      currentBatch = [];
    }
  }

  if (currentBatch.length > 0) {
    yield currentBatch;
  }
}

/**
 * Resolve uma única faixa ou busca textual priorizando InnerTube WEB_REMIX (buscas textuais)
 * e recorrendo ao yt-dlp com prioridade --no-cookies como fallback.
 */
export async function resolveSingleYoutubeTrack(
  queryOrUrl: string,
  source: TrackSource,
  requestedBy?: string,
  signal?: AbortSignal,
  processRunner = runProcessToBuffer,
  searchImpl?: typeof searchYoutubeMusic,
): Promise<CompactTrack> {
  const isUrl = queryOrUrl.startsWith('http://') || queryOrUrl.startsWith('https://');

  // Aciona busca rápida via InnerTube quando não há runner customizado injetado (ou quando searchImpl é explícito).
  const activeSearch =
    searchImpl ?? (processRunner === runProcessToBuffer ? searchYoutubeMusic : undefined);

  if (!isUrl && activeSearch) {
    try {
      const songCandidates = await activeSearch(queryOrUrl, {
        targetSource: source,
        requestedBy,
        songsOnly: true,
        signal,
      });
      const songMatch = selectBestInnerTubeCandidate(songCandidates, queryOrUrl, 0, 25, false);
      if (songMatch) {
        return songMatch;
      }

      const generalCandidates = await activeSearch(queryOrUrl, {
        targetSource: source,
        requestedBy,
        songsOnly: false,
        signal,
      });
      const generalMatch = selectBestInnerTubeCandidate(
        generalCandidates,
        queryOrUrl,
        0,
        25,
        false,
      );
      if (generalMatch) {
        return generalMatch;
      }
    } catch {
      if (signal?.aborted) {
        throw new Error('Busca cancelada via AbortSignal.');
      }
      // Falha ou timeout no InnerTube cai automaticamente para o yt-dlp.
    }
  }

  const { ytdlpPath, ytdlpCookieArgs } = getEnvConfig();
  const target = isUrl ? queryOrUrl : `ytsearch5:${queryOrUrl}`;

  const baseArgs = [
    '--ignore-config',
    '--dump-single-json',
    '--no-playlist',
    '--flat-playlist',
    '--no-warnings',
    '--geo-bypass',
    target,
  ];

  const buffer = await runYtDlpWithCookiePriority(
    ytdlpPath,
    baseArgs,
    ytdlpCookieArgs,
    {
      signal,
      timeoutMs: 20_000,
      maxBytes: 5 * 1024 * 1024,
    },
    processRunner,
  );

  const text = buffer.toString('utf-8').trim();
  const parsed = JSON.parse(text) as YtDlpJsonItem & { entries?: YtDlpJsonItem[] };
  const rawEntries =
    Array.isArray(parsed.entries) && parsed.entries.length > 0 ? parsed.entries : [parsed];

  const candidates = rawEntries
    .map((item) => parseYtDlpJsonLine(JSON.stringify(item), source, requestedBy))
    .filter((item): item is CompactTrack => item !== undefined);

  if (candidates.length === 0) {
    throw new Error(`Nenhuma faixa encontrada para: ${queryOrUrl}`);
  }

  if (!isUrl && candidates.length > 1) {
    const rules = buildVariantMatchRules(queryOrUrl);
    const preferred = candidates.find((c) => matchesVariantRules(c.title, rules));
    if (preferred) {
      return preferred;
    }
  }

  return candidates[0] as CompactTrack;
}

/**
 * Resolve uma playlist do YouTube ou YouTube Music de até 25.000 músicas em streaming NDJSON.
 * Prioriza --no-cookies e recorre a cookies apenas se nenhuma faixa for emitida.
 */
export async function* resolveYoutubePlaylistStream(
  playlistUrl: string,
  source: TrackSource,
  requestedBy?: string,
  maxTracks = 25_000,
  signal?: AbortSignal,
): AsyncGenerator<CompactTrack[], void, undefined> {
  const { ytdlpPath, ytdlpCookieArgs } = getEnvConfig();
  const baseArgs = [
    '--ignore-config',
    '--flat-playlist',
    '--dump-json',
    '--no-warnings',
    '--ignore-errors',
    '--playlist-end',
    String(maxTracks),
    playlistUrl,
  ];

  let emittedAny = false;
  const primaryLines = streamProcessLines(ytdlpPath, ['--no-cookies', ...baseArgs], { signal });
  for await (const batch of chunkPlaylistStream(
    primaryLines,
    source,
    requestedBy,
    maxTracks,
    100,
  )) {
    emittedAny = true;
    yield batch;
  }

  if (!emittedAny && !signal?.aborted && ytdlpCookieArgs.length > 0) {
    const fallbackLines = streamProcessLines(ytdlpPath, [...ytdlpCookieArgs, ...baseArgs], {
      signal,
    });
    for await (const batch of chunkPlaylistStream(
      fallbackLines,
      source,
      requestedBy,
      maxTracks,
      100,
    )) {
      yield batch;
    }
  }
}
