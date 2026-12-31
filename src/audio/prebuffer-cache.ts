import type { PassThrough } from 'node:stream';
import { getEnvConfig } from '../config/env.js';
import { type CompactTrack, buildVariantMatchRules } from '../queue/track.js';
import {
  searchYoutubeMusic,
  selectBestInnerTubeCandidate,
} from '../resolvers/ytmusic-innertube.js';
import { logger } from '../utils/logger.js';
import {
  isYoutubeAuthError,
  runProcessProgressive,
  runProcessToBuffer,
  runYtDlpWithCookiePriority,
} from '../utils/process-runner.js';
import { type DiskAudioCache, getDefaultDiskAudioCache } from './disk-audio-cache.js';
import { detectContainerFormat } from './stream-pipeline.js';

// Resultado do carregamento de áudio para reprodução.
export type PrebufferedAudio =
  | {
      readonly mode: 'ram';
      readonly buffer: Buffer;
    }
  | {
      readonly mode: 'progressive';
      readonly container: 'webm' | 'ogg';
      readonly stream: PassThrough;
      readonly completedBuffer: Promise<Buffer | undefined>;
    }
  | {
      readonly mode: 'direct-url';
      readonly streamUrl: string;
    };

export interface TrackAudioLoadOptions {
  readonly progressive?: boolean;
}

export type TrackAudioLoader = (
  track: CompactTrack,
  maxRamBytes: number,
  signal: AbortSignal,
  options?: TrackAudioLoadOptions,
) => Promise<PrebufferedAudio>;

export interface DefaultYtDlpLoaderOptions extends TrackAudioLoadOptions {
  readonly searchImpl?: typeof searchYoutubeMusic;
  readonly progressiveRunner?: typeof runProcessProgressive;
}

interface GuildCacheState {
  readonly entries: Map<string, PrebufferedAudio>;
  readonly inFlight: Map<
    string,
    {
      readonly promise: Promise<PrebufferedAudio>;
      readonly controller: AbortController;
    }
  >;
  readonly pendingCompletedBuffers: Map<string, Promise<Buffer | undefined>>;
  readonly progressiveControllers: Map<string, AbortController>;
}

const MAX_RAM_TRACK_DURATION_MS = 15 * 60 * 1000;
const DURATION_TOLERANCE_SEC = 25;
const PROGRESSIVE_START_BYTES = 64 * 1024;
const PROGRESSIVE_HIGH_WATER_MARK = 128 * 1024;

interface SearchAttempt {
  readonly target: string;
  readonly matchFilter?: string;
}

function buildSearchMatchFilter(track: CompactTrack, strictDuration: boolean): string | undefined {
  const rules = buildVariantMatchRules(track.title);
  const clauses: string[] = [];

  if (strictDuration && track.durationMs > 0) {
    const durationSec = Math.round(track.durationMs / 1000);
    const minSec = Math.max(1, durationSec - DURATION_TOLERANCE_SEC);
    const maxSec = durationSec + DURATION_TOLERANCE_SEC;
    clauses.push(`duration >= ${minSec} & duration <= ${maxSec}`);
  }

  for (const pattern of rules.requiredPatterns) {
    clauses.push(`title ~= "(?i)${pattern}"`);
  }
  if (rules.excludedPatterns.length > 0) {
    clauses.push(`title !~=? "(?i)(${rules.excludedPatterns.join('|')})"`);
  }

  return clauses.length > 0 ? clauses.join(' & ') : undefined;
}

async function resolveLazyTrackViaInnerTube(
  track: CompactTrack,
  cleanLocator: string,
  signal: AbortSignal,
  searchFn: typeof searchYoutubeMusic,
): Promise<string | undefined> {
  try {
    const songCandidates = await searchFn(cleanLocator, {
      targetSource: 'ytmusic',
      songsOnly: true,
      signal,
    });
    const songMatch = selectBestInnerTubeCandidate(
      songCandidates,
      track.title,
      track.durationMs,
      DURATION_TOLERANCE_SEC,
      false,
    );
    if (songMatch) {
      return songMatch.locator;
    }

    const generalCandidates = await searchFn(cleanLocator, {
      targetSource: 'ytmusic',
      songsOnly: false,
      signal,
    });
    const generalMatch = selectBestInnerTubeCandidate(
      generalCandidates,
      track.title,
      track.durationMs,
      DURATION_TOLERANCE_SEC,
      false,
    );
    return generalMatch?.locator;
  } catch {
    return undefined;
  }
}

/**
 * Loader padrão que utiliza o yt-dlp (priorizando --no-cookies e formato 251 WebM/Opus),
 * acelera buscas lazy do Spotify via InnerTube WEB_REMIX e oferece entrega progressiva
 * (Tee-Stream com 64 KB iniciais) em partidas a frio.
 */
export async function defaultYtDlpRamLoader(
  track: CompactTrack,
  maxRamBytes: number,
  signal: AbortSignal,
  processRunner = runProcessToBuffer,
  options: DefaultYtDlpLoaderOptions = {},
): Promise<PrebufferedAudio> {
  const { ytdlpPath, ytdlpCookieArgs } = getEnvConfig();
  const isHttp = track.locator.startsWith('http://') || track.locator.startsWith('https://');
  const useProgressive =
    options.progressive === true &&
    track.durationMs <= MAX_RAM_TRACK_DURATION_MS &&
    (options.progressiveRunner !== undefined || processRunner === runProcessToBuffer);
  const progressiveRunner = options.progressiveRunner ?? runProcessProgressive;

  const fetchTarget = async ({ target, matchFilter }: SearchAttempt): Promise<PrebufferedAudio> => {
    const isMultiSearch = target.startsWith('ytsearch') && !target.startsWith('ytsearch1:');
    const playlistArgs = isMultiSearch ? ['--max-downloads', '1'] : ['--no-playlist'];
    const filterArgs = matchFilter ? ['--match-filter', matchFilter] : [];
    // yt-dlp encerra com código 101 (MaxDownloadsReached) ao concluir o download com --max-downloads.
    const acceptedExitCodes = isMultiSearch ? [0, 101] : [0];

    // Faixas muito longas (> 15 min) usam URL de stream para evitar alocar dezenas de MB na RAM.
    if (track.durationMs > MAX_RAM_TRACK_DURATION_MS) {
      const urlBuf = await runYtDlpWithCookiePriority(
        ytdlpPath,
        [
          '--ignore-config',
          '--js-runtimes',
          'node',
          '-f',
          '251/bestaudio[acodec=opus]/bestaudio',
          '-g',
          ...playlistArgs,
          ...filterArgs,
          '--no-warnings',
          target,
        ],
        ytdlpCookieArgs,
        { signal, timeoutMs: 20_000, maxBytes: 64 * 1024, acceptedExitCodes },
        processRunner,
      );
      const streamUrl = urlBuf.toString('utf-8').trim().split(/\r?\n/)[0]?.trim();
      if (!streamUrl) {
        throw new Error(`Não foi possível obter URL de stream para faixa longa: ${track.title}`);
      }
      return { mode: 'direct-url', streamUrl };
    }

    const downloadArgs = [
      '--ignore-config',
      '-f',
      '251/250/249/bestaudio[acodec=opus]/bestaudio',
      '-o',
      '-',
      ...playlistArgs,
      ...filterArgs,
      '--no-warnings',
      '--no-part',
      '--concurrent-fragments',
      '4',
      target,
    ];

    if (useProgressive) {
      const runProgressiveAttempt = async (extraArgs: readonly string[]) =>
        progressiveRunner(ytdlpPath, [...extraArgs, ...downloadArgs], {
          signal,
          timeoutMs: 45_000,
          maxBytes: maxRamBytes,
          acceptedExitCodes,
          startThresholdBytes: PROGRESSIVE_START_BYTES,
          highWaterMarkBytes: PROGRESSIVE_HIGH_WATER_MARK,
          shouldStream: (initialBuf) => {
            const fmt = detectContainerFormat(initialBuf);
            return fmt === 'webm' || fmt === 'ogg';
          },
        });

      const toAudioResult = (
        res: Awaited<ReturnType<typeof progressiveRunner>>,
      ): PrebufferedAudio | undefined => {
        if (res.kind === 'stream') {
          const container = detectContainerFormat(res.initialBuffer);
          if (container === 'webm' || container === 'ogg') {
            return {
              mode: 'progressive',
              container,
              stream: res.stream,
              completedBuffer: res.completedBuffer,
            };
          }
          return undefined;
        }
        if (res.buffer.length === 0) {
          throw new Error(`Buffer de áudio vazio retornado para a faixa: ${track.title}`);
        }
        return {
          mode: 'ram',
          buffer: res.buffer,
        };
      };

      // Em partida a frio com URL direta, prioriza ios_producer (sem ad-gate de 4s do tv_samsung).
      if (target.startsWith('http://') || target.startsWith('https://')) {
        try {
          const fastResult = await runProgressiveAttempt([
            '--no-cookies',
            '--extractor-args',
            'youtube:player_client=ios_producer',
          ]);
          const fastAudio = toAudioResult(fastResult);
          if (fastAudio) {
            return fastAudio;
          }
        } catch (err) {
          if (signal.aborted) {
            throw err;
          }
          // Fallback silencioso para cliente padrão (WebM/Opus 251 com JS runtime node).
        }
      }

      let result: Awaited<ReturnType<typeof progressiveRunner>>;
      try {
        result = await runProgressiveAttempt(['--no-cookies', '--js-runtimes', 'node']);
      } catch (err) {
        if (signal.aborted || ytdlpCookieArgs.length === 0 || !isYoutubeAuthError(err)) {
          throw err;
        }
        result = await runProgressiveAttempt([...ytdlpCookieArgs, '--js-runtimes', 'node']);
      }

      const progressiveAudio = toAudioResult(result);
      if (progressiveAudio) {
        return progressiveAudio;
      }
    }

    // Baixa os pacotes WebM/Opus (formato 251) diretamente via stdout para a memória RAM.
    const audioBuffer = await runYtDlpWithCookiePriority(
      ytdlpPath,
      ['--js-runtimes', 'node', ...downloadArgs],
      ytdlpCookieArgs,
      {
        signal,
        timeoutMs: 45_000,
        maxBytes: maxRamBytes,
        acceptedExitCodes,
      },
      processRunner,
    );

    if (audioBuffer.length === 0) {
      throw new Error(`Buffer de áudio vazio retornado para a faixa: ${track.title}`);
    }

    return {
      mode: 'ram',
      buffer: audioBuffer,
    };
  };

  const cleanArtist = (track.artist ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanTitle = track.title
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanLocator = track.locator
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const hasDistinctArtist =
    cleanArtist.length > 0 && !cleanTitle.toLowerCase().includes(cleanArtist.toLowerCase());

  const strictFilter = buildSearchMatchFilter(track, true);
  const variantFilter = buildSearchMatchFilter(track, false);
  const baseQuery = hasDistinctArtist ? `${cleanArtist} - ${cleanTitle}` : cleanTitle;
  const altQuery = hasDistinctArtist ? `${cleanArtist} ${cleanTitle}` : cleanTitle;

  const attempts: SearchAttempt[] = [];
  const pushUniqueAttempt = (attempt: SearchAttempt): void => {
    if (
      !attempts.some((a) => a.target === attempt.target && a.matchFilter === attempt.matchFilter)
    ) {
      attempts.push(attempt);
    }
  };

  // Para faixas lazy (ex.: Spotify), tenta resolver o videoId via InnerTube (~700ms) antes de ytsearch5.
  const activeSearch =
    options.searchImpl ?? (processRunner === runProcessToBuffer ? searchYoutubeMusic : undefined);

  if (isHttp) {
    pushUniqueAttempt({ target: track.locator });
    pushUniqueAttempt({ target: `ytsearch5:${baseQuery}`, matchFilter: strictFilter });
  } else {
    if (activeSearch && !signal.aborted) {
      const resolvedUrl = await resolveLazyTrackViaInnerTube(
        track,
        cleanLocator,
        signal,
        activeSearch,
      );
      if (resolvedUrl) {
        pushUniqueAttempt({ target: resolvedUrl });
      }
    }
    pushUniqueAttempt({ target: `ytsearch5:${cleanLocator}`, matchFilter: strictFilter });
  }

  if (strictFilter && variantFilter && strictFilter !== variantFilter) {
    pushUniqueAttempt({
      target: `ytsearch5:${isHttp ? baseQuery : cleanLocator}`,
      matchFilter: variantFilter,
    });
  }

  // Fallback final sem filtro restritivo caso nenhuma correspondência atenda aos critérios.
  pushUniqueAttempt({ target: `ytsearch1:${altQuery}` });

  let lastErr: unknown;
  for (const attempt of attempts) {
    try {
      return await fetchTarget(attempt);
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * Gerenciador de pré-buffering em memória RAM (faixas N e N+1) integrado ao cache
 * persistente SLRU em disco e à entrega progressiva em partidas a frio.
 */
export class PrebufferCache {
  private readonly maxRamBytes: number;
  private readonly loader: TrackAudioLoader;
  private readonly diskCache?: DiskAudioCache;
  private readonly guilds = new Map<string, GuildCacheState>();

  constructor(
    maxRamBytes?: number,
    customLoader?: TrackAudioLoader,
    diskCache?: DiskAudioCache | null,
  ) {
    this.maxRamBytes = maxRamBytes ?? getEnvConfig().maxRamBufferBytes;
    this.loader =
      customLoader ??
      ((track, maxBytes, signal, opts) =>
        defaultYtDlpRamLoader(track, maxBytes, signal, runProcessToBuffer, opts));
    if (diskCache === null) {
      this.diskCache = undefined;
    } else if (diskCache !== undefined) {
      this.diskCache = diskCache;
    } else if (!customLoader) {
      this.diskCache = getDefaultDiskAudioCache();
    }
  }

  private getGuildState(guildId: string): GuildCacheState {
    let state = this.guilds.get(guildId);
    if (!state) {
      state = {
        entries: new Map(),
        inFlight: new Map(),
        pendingCompletedBuffers: new Map(),
        progressiveControllers: new Map(),
      };
      this.guilds.set(guildId, state);
    }
    return state;
  }

  // Obtém o áudio da faixa (RAM hit -> in-flight -> Disk SLRU hit -> download/tee-stream).
  public async acquire(
    guildId: string,
    track: CompactTrack,
    options?: TrackAudioLoadOptions,
  ): Promise<PrebufferedAudio> {
    const state = this.getGuildState(guildId);

    const cached = state.entries.get(track.id);
    if (cached) {
      return cached;
    }

    const existingFlight = state.inFlight.get(track.id);
    if (existingFlight) {
      return existingFlight.promise;
    }

    if (this.diskCache?.enabled) {
      const diskBuffer = await this.diskCache.get(track);
      if (diskBuffer) {
        const audio: PrebufferedAudio = { mode: 'ram', buffer: diskBuffer };
        state.entries.set(track.id, audio);
        return audio;
      }
    }

    const controller = new AbortController();
    const promise = this.loader(track, this.maxRamBytes, controller.signal, options)
      .then((result) => {
        state.inFlight.delete(track.id);
        if (result.mode === 'progressive') {
          state.progressiveControllers.set(track.id, controller);
          const completionPromise = result.completedBuffer.then((fullBuffer) => {
            if (state.progressiveControllers.get(track.id) === controller) {
              state.progressiveControllers.delete(track.id);
            }
            if (state.pendingCompletedBuffers.get(track.id) === completionPromise) {
              state.pendingCompletedBuffers.delete(track.id);
            }
            if (fullBuffer && !controller.signal.aborted && this.guilds.get(guildId) === state) {
              state.entries.set(track.id, { mode: 'ram', buffer: fullBuffer });
            }
            return fullBuffer;
          });
          state.pendingCompletedBuffers.set(track.id, completionPromise);
          return result;
        }
        state.entries.set(track.id, result);
        return result;
      })
      .catch((err) => {
        state.inFlight.delete(track.id);
        throw err;
      });

    state.inFlight.set(track.id, { promise, controller });
    return promise;
  }

  // Persiste ou promove no cache SLRU em disco quando a faixa atinge >= 15% de escuta efetiva.
  public async notifyTrackQualified(guildId: string, track: CompactTrack): Promise<boolean> {
    if (!this.diskCache?.enabled) {
      return false;
    }

    const state = this.guilds.get(guildId);
    let buffer: Buffer | undefined;

    const ramEntry = state?.entries.get(track.id);
    if (ramEntry?.mode === 'ram') {
      buffer = ramEntry.buffer;
    } else {
      const pending = state?.pendingCompletedBuffers.get(track.id);
      if (pending) {
        buffer = await pending;
      }
    }

    return this.diskCache.recordQualified(track, buffer);
  }

  // Pré-carrega a próxima faixa (N+1) em segundo plano (download completo em RAM) e limpa faixas antigas.
  public async prefetch(
    guildId: string,
    nextTrack: CompactTrack | undefined,
    keepTrackIds: readonly string[],
  ): Promise<void> {
    this.retainOnly(guildId, keepTrackIds);
    if (!nextTrack) {
      return;
    }

    try {
      await this.acquire(guildId, nextTrack, { progressive: false });
    } catch (err) {
      logger.warn('PrebufferCache', `Falha no pré-carregamento da faixa N+1 (${nextTrack.title})`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Mantém na RAM apenas os IDs informados (tipicamente [faixaAtual.id, proximaFaixa.id]).
  public retainOnly(guildId: string, keepTrackIds: readonly string[]): void {
    const state = this.guilds.get(guildId);
    if (!state) return;

    const allowed = new Set(keepTrackIds);

    for (const key of state.entries.keys()) {
      if (!allowed.has(key)) {
        state.entries.delete(key);
      }
    }

    for (const [key, flight] of state.inFlight.entries()) {
      if (!allowed.has(key)) {
        flight.controller.abort();
        state.inFlight.delete(key);
      }
    }

    for (const [key, controller] of state.progressiveControllers.entries()) {
      if (!allowed.has(key)) {
        controller.abort();
        state.progressiveControllers.delete(key);
        state.pendingCompletedBuffers.delete(key);
      }
    }
  }

  // Retorna os IDs atualmente armazenados em RAM para um servidor (útil para diagnóstico e testes).
  public getCachedTrackIds(guildId: string): string[] {
    const state = this.guilds.get(guildId);
    return state ? Array.from(state.entries.keys()) : [];
  }

  // Libera imediatamente toda a memória RAM e cancela downloads pendentes do servidor.
  public clearGuild(guildId: string): void {
    const state = this.guilds.get(guildId);
    if (!state) return;

    for (const flight of state.inFlight.values()) {
      flight.controller.abort();
    }
    for (const controller of state.progressiveControllers.values()) {
      controller.abort();
    }
    state.inFlight.clear();
    state.progressiveControllers.clear();
    state.pendingCompletedBuffers.clear();
    state.entries.clear();
    this.guilds.delete(guildId);
  }
}
