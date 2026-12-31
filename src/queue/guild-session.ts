import {
  type AudioPlayer,
  AudioPlayerStatus,
  type AudioResource,
  NoSubscriberBehavior,
  type VoiceConnection,
  VoiceConnectionStatus,
  createAudioPlayer,
  getVoiceConnection,
} from '@discordjs/voice';
import type { TextBasedChannel } from 'discord.js';
import { PrebufferCache } from '../audio/prebuffer-cache.js';
import { createLowJitterAudioResource } from '../audio/stream-pipeline.js';
import { getEnvConfig } from '../config/env.js';
import { type GuildAutoplayStore, defaultGuildAutoplayStore } from '../config/guild-settings.js';
import {
  type AutoplayOptions,
  buildTrackDedupeKey,
  extractPrimaryArtistKey,
  fetchAutoplayRecommendations,
} from '../resolvers/autoplay-resolver.js';
import { logger } from '../utils/logger.js';
import { TrackQueue } from './ring-queue.js';
import {
  type AutoplayBlacklistCategory,
  type CompactTrack,
  formatDuration,
  getSourceLabel,
} from './track.js';

export type PlayResourceFn = (resource: AudioResource) => void;
export type TextSender = { send(content: string): Promise<unknown> };
export type AutoplayRecommendationFn = (
  seedTrack: CompactTrack,
  options?: AutoplayOptions,
) => Promise<CompactTrack[]>;

const MAX_AUTOPLAY_HISTORY = 500;
const AUTOPLAY_LEAD_TIME_MS = 20_000;
const MAX_RECENT_ARTISTS = 3;
const MAX_AUTOPLAY_SEEDS = 12;
const SEED_QUALIFICATION_RATIO = 0.15;

/**
 * Orquestrador de reprodução por servidor Discord (Guild).
 * Coordena a fila de até 25.000 músicas, ingestão em background, pré-buffering em RAM (N e N+1)
 * e ciclo de vida do AudioPlayer sem desconectar ao fim da fila.
 */
export class GuildSession {
  public readonly guildId: string;
  public readonly queue: TrackQueue;
  public readonly player: AudioPlayer;

  private readonly prebufferCache: PrebufferCache;
  private readonly customPlayResource?: PlayResourceFn;
  private readonly autoplayFetcher: AutoplayRecommendationFn;
  private readonly autoplayStore: GuildAutoplayStore;

  private currentTrack?: CompactTrack;
  private lastPlayedTrack?: CompactTrack;
  private trackAbortController?: AbortController;
  private ingestAbortController?: AbortController;
  private autoplayAbortController?: AbortController;
  private autoplayInFlight?: Promise<CompactTrack[]>;
  private autoplayTimer?: ReturnType<typeof setTimeout>;
  private seedQualificationTimer?: ReturnType<typeof setTimeout>;
  private trackElapsedBeforePauseMs = 0;
  private trackResumedAtMs?: number;
  private trackPaused = false;
  private primeSeedTrack?: CompactTrack;
  private seedTracks: CompactTrack[] = [];
  private readonly qualifiedSeedIds = new Set<string>();
  private currentTrackDiskQualified = false;
  private readonly playedInThreadIds = new Set<string>();
  private readonly historyIds = new Set<string>();
  private readonly historyKeys = new Set<string>();
  private readonly historyOrder: Array<{ readonly id: string; readonly key: string }> = [];
  private readonly recentArtists: string[] = [];
  private autoplayEnabled: boolean;
  private readonly autoplayBlacklist: Set<AutoplayBlacklistCategory>;
  private ingestingPlaylistCount = 0;
  private transitioning = false;
  private destroyed = false;
  private textChannel?: TextSender | null;

  constructor(
    guildId: string,
    maxQueueSize = getEnvConfig().maxQueueSize,
    prebufferCache?: PrebufferCache,
    customPlayResource?: PlayResourceFn,
    autoplayFetcher?: AutoplayRecommendationFn,
    autoplayStore?: GuildAutoplayStore,
  ) {
    this.guildId = guildId;
    this.queue = new TrackQueue(maxQueueSize);
    this.prebufferCache = prebufferCache ?? new PrebufferCache();
    this.customPlayResource = customPlayResource;
    this.autoplayFetcher = autoplayFetcher ?? fetchAutoplayRecommendations;
    this.autoplayStore = autoplayStore ?? defaultGuildAutoplayStore;
    this.autoplayEnabled = this.autoplayStore.getAutoplay(guildId);
    this.autoplayBlacklist = new Set(this.autoplayStore.getAutoplayBlacklist(guildId));

    this.player = createAudioPlayer({
      behaviors: {
        // Evita pausar ou acelerar pacotes caso o bot fique momentaneamente sem assinantes UDP.
        noSubscriber: NoSubscriberBehavior.Play,
        maxMissedFrames: 250,
      },
    });

    this.player.on(AudioPlayerStatus.Idle, () => {
      if (!this.destroyed && !this.transitioning) {
        void this.advanceToNextTrack();
      }
    });

    this.player.on('error', (err) => {
      logger.error(
        'GuildSession',
        `Erro durante reprodução na guild ${this.guildId} (${this.currentTrack?.title ?? 'desconhecida'})`,
        err,
      );
      if (!this.destroyed && !this.transitioning) {
        void this.advanceToNextTrack();
      }
    });
  }

  // Faixa atualmente em reprodução.
  public get nowPlaying(): CompactTrack | undefined {
    return this.currentTrack;
  }

  // Indica se há uma playlist grande sendo ingerida em segundo plano.
  public get isIngestingPlaylist(): boolean {
    return this.ingestingPlaylistCount > 0;
  }

  // Indica se a sessão foi destruída.
  public get isDestroyed(): boolean {
    return this.destroyed;
  }

  // Indica se o modo de reprodução contínua (Autoplay) está ativo.
  public get autoplay(): boolean {
    return this.autoplayEnabled;
  }

  // Categorias atualmente bloqueadas para substituições automáticas no Autoplay.
  public get blacklist(): readonly AutoplayBlacklistCategory[] {
    return Array.from(this.autoplayBlacklist);
  }

  // Semente-âncora imutável que preserva o estilo original da sessão de Autoplay.
  public get primeSeed(): CompactTrack | undefined {
    return this.primeSeedTrack;
  }

  // Janela deslizante de até 12 sementes qualificadas por tempo efetivo de escuta (>= 15%).
  public get autoplaySeeds(): readonly CompactTrack[] {
    return this.seedTracks;
  }

  // Atualiza e persiste as categorias bloqueadas exclusivamente para o Autoplay do servidor.
  public updateBlacklist(
    action: 'add' | 'remove' | 'toggle' | 'clear',
    category?: AutoplayBlacklistCategory,
  ): { readonly active: boolean; readonly categories: readonly AutoplayBlacklistCategory[] } {
    if (action === 'clear') {
      this.autoplayBlacklist.clear();
      this.autoplayStore.setAutoplayBlacklist(this.guildId, []);
      return { active: false, categories: [] };
    }

    if (!category) {
      return { active: false, categories: this.blacklist };
    }

    let active: boolean;
    if (action === 'add') {
      this.autoplayBlacklist.add(category);
      active = true;
    } else if (action === 'remove') {
      this.autoplayBlacklist.delete(category);
      active = false;
    } else if (this.autoplayBlacklist.has(category)) {
      this.autoplayBlacklist.delete(category);
      active = false;
    } else {
      this.autoplayBlacklist.add(category);
      active = true;
    }

    const categories = this.blacklist;
    this.autoplayStore.setAutoplayBlacklist(this.guildId, categories);
    return { active, categories };
  }

  // Ativa ou desativa o modo Autoplay de forma persistente para o servidor e agenda recomendação quando aplicável.
  public setAutoplay(enabled: boolean): void {
    this.autoplayEnabled = enabled;
    this.autoplayStore.setAutoplay(this.guildId, enabled);
    if (!enabled) {
      this.clearAutoplayTimer();
      this.autoplayAbortController?.abort();
      return;
    }

    const seed = this.currentTrack ?? this.lastPlayedTrack;
    if (seed) {
      this.scheduleAutoplayForTrack(seed);
    }
  }

  private clearAutoplayTimer(): void {
    if (this.autoplayTimer) {
      clearTimeout(this.autoplayTimer);
      this.autoplayTimer = undefined;
    }
  }

  private clearSeedQualificationTimer(): void {
    if (this.seedQualificationTimer) {
      clearTimeout(this.seedQualificationTimer);
      this.seedQualificationTimer = undefined;
    }
  }

  private resetAutoplaySeeds(initialTrack?: CompactTrack): void {
    this.clearSeedQualificationTimer();
    this.seedTracks = [];
    this.qualifiedSeedIds.clear();
    this.playedInThreadIds.clear();
    this.primeSeedTrack = initialTrack;
    if (initialTrack) {
      this.seedTracks.push(initialTrack);
      this.qualifiedSeedIds.add(initialTrack.id);
    }
  }

  // Adiciona faixa qualificada à janela multi-semente (máx. 12), sem jamais evictar primeSeedTrack.
  private qualifyTrackForSeed(track: CompactTrack): void {
    if (!this.primeSeedTrack || this.seedTracks.length === 0) {
      this.resetAutoplaySeeds(track);
      return;
    }

    this.qualifiedSeedIds.add(track.id);
    this.seedTracks = this.seedTracks.filter((item) => item.id !== track.id);
    this.seedTracks.push(track);

    while (this.seedTracks.length > MAX_AUTOPLAY_SEEDS) {
      const evictIndex = this.seedTracks.findIndex((item) => item.id !== this.primeSeedTrack?.id);
      if (evictIndex === -1) {
        break;
      }
      const [removed] = this.seedTracks.splice(evictIndex, 1);
      if (removed) {
        this.qualifiedSeedIds.delete(removed.id);
      }
    }
  }

  private markTrackListenQualified(track: CompactTrack): void {
    if (!this.qualifiedSeedIds.has(track.id)) {
      this.qualifyTrackForSeed(track);
    }
    if (!this.currentTrackDiskQualified && this.currentTrack?.id === track.id) {
      this.currentTrackDiskQualified = true;
      void this.prebufferCache.notifyTrackQualified(this.guildId, track);
    }
  }

  private checkCurrentTrackSeedQualification(): void {
    const track = this.currentTrack;
    if (!track || track.durationMs <= 0) {
      return;
    }
    if (this.getCurrentTrackElapsedMs() >= track.durationMs * SEED_QUALIFICATION_RATIO) {
      this.markTrackListenQualified(track);
    }
  }

  private scheduleSeedQualification(track: CompactTrack): void {
    this.clearSeedQualificationTimer();
    if (this.destroyed || this.trackPaused || track.durationMs <= 0) {
      return;
    }
    if (this.qualifiedSeedIds.has(track.id) && this.currentTrackDiskQualified) {
      return;
    }

    const requiredMs = Math.ceil(track.durationMs * SEED_QUALIFICATION_RATIO);
    const remainingMs = Math.max(0, requiredMs - this.getCurrentTrackElapsedMs());
    if (remainingMs === 0) {
      this.markTrackListenQualified(track);
      return;
    }

    this.seedQualificationTimer = setTimeout(() => {
      this.seedQualificationTimer = undefined;
      if (!this.destroyed && !this.trackPaused && this.currentTrack?.id === track.id) {
        this.markTrackListenQualified(track);
      }
    }, remainingMs);
    this.seedQualificationTimer.unref?.();
  }

  private getCurrentTrackElapsedMs(): number {
    if (!this.currentTrack) {
      return 0;
    }
    const runningMs =
      !this.trackPaused && this.trackResumedAtMs !== undefined
        ? Math.max(0, Date.now() - this.trackResumedAtMs)
        : 0;
    return this.trackElapsedBeforePauseMs + runningMs;
  }

  private recordRecentArtist(track: CompactTrack): void {
    const artist = extractPrimaryArtistKey(track);
    if (!artist) {
      return;
    }
    const existingIdx = this.recentArtists.indexOf(artist);
    if (existingIdx !== -1) {
      this.recentArtists.splice(existingIdx, 1);
    }
    this.recentArtists.push(artist);
    if (this.recentArtists.length > MAX_RECENT_ARTISTS) {
      this.recentArtists.shift();
    }
  }

  private scheduleAutoplayForTrack(seedTrack: CompactTrack): void {
    this.clearAutoplayTimer();
    if (!this.canTriggerAutoplay() || this.trackPaused) {
      return;
    }

    if (this.currentTrack?.id !== seedTrack.id) {
      void this.maybeFillAutoplay(seedTrack);
      return;
    }

    const delayMs =
      seedTrack.durationMs <= 0
        ? 0
        : Math.max(
            0,
            seedTrack.durationMs - this.getCurrentTrackElapsedMs() - AUTOPLAY_LEAD_TIME_MS,
          );

    if (delayMs === 0) {
      void this.maybeFillAutoplay(seedTrack);
      return;
    }

    this.autoplayTimer = setTimeout(() => {
      this.autoplayTimer = undefined;
      if (this.currentTrack?.id === seedTrack.id && this.canTriggerAutoplay()) {
        void this.maybeFillAutoplay(seedTrack);
      }
    }, delayMs);
    this.autoplayTimer.unref?.();
  }

  private recordHistory(track: CompactTrack): void {
    const key = buildTrackDedupeKey(track);
    if (this.historyIds.has(track.id) && (!key || this.historyKeys.has(key))) {
      return;
    }

    this.historyIds.add(track.id);
    if (key) {
      this.historyKeys.add(key);
    }
    this.historyOrder.push({ id: track.id, key });

    if (this.historyOrder.length > MAX_AUTOPLAY_HISTORY) {
      const removed = this.historyOrder.shift();
      if (removed) {
        this.historyIds.delete(removed.id);
        if (removed.key) {
          this.historyKeys.delete(removed.key);
        }
      }
    }
  }

  private canTriggerAutoplay(): boolean {
    return (
      !this.destroyed &&
      this.autoplayEnabled &&
      this.queue.loopMode === 'off' &&
      this.queue.size === 0 &&
      !this.isIngestingPlaylist
    );
  }

  private maybeFillAutoplay(seedTrack: CompactTrack): Promise<CompactTrack[]> {
    if (!this.canTriggerAutoplay()) {
      return Promise.resolve([]);
    }

    if (this.autoplayInFlight) {
      return this.autoplayInFlight;
    }

    const controller = new AbortController();
    this.autoplayAbortController = controller;

    const runFetch = async (includeThreadIds: boolean): Promise<CompactTrack[]> => {
      const excludeIds = new Set(this.historyIds);
      if (includeThreadIds) {
        for (const id of this.playedInThreadIds) {
          excludeIds.add(id);
        }
      }
      return this.autoplayFetcher(seedTrack, {
        limit: 1,
        primeSeedTrack: this.primeSeedTrack,
        seedTracks: [...this.seedTracks],
        currentAlbumId: seedTrack.albumId,
        excludeIds,
        excludeKeys: new Set(this.historyKeys),
        excludeArtists: new Set(this.recentArtists),
        blacklist: this.blacklist,
        signal: controller.signal,
      });
    };

    const task = runFetch(true)
      .then(async (initialRecommendations) => {
        let recommendations = initialRecommendations;
        if (
          recommendations.length === 0 &&
          !controller.signal.aborted &&
          this.playedInThreadIds.size > 0
        ) {
          // Recuperação de exaustão equivalente ao evolveSeedTracks do Rythm.
          this.playedInThreadIds.clear();
          recommendations = await runFetch(false);
        }

        if (
          controller.signal.aborted ||
          !this.canTriggerAutoplay() ||
          recommendations.length === 0
        ) {
          return [];
        }

        for (const item of recommendations) {
          this.playedInThreadIds.add(item.id);
          this.recordHistory(item);
        }

        if (!this.currentTrack && !this.transitioning) {
          await this.enqueueAndPlay(recommendations);
        } else {
          this.queue.enqueueBatch(recommendations);
          this.triggerNextTrackPrefetch();
        }
        return recommendations;
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          logger.warn(
            'GuildSession',
            `Falha ao gerar recomendações de Autoplay na guild ${this.guildId}`,
            {
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
        return [];
      })
      .finally(() => {
        if (this.autoplayAbortController === controller) {
          this.autoplayAbortController = undefined;
        }
        this.autoplayInFlight = undefined;
      });

    this.autoplayInFlight = task;
    return task;
  }

  // Define o canal de texto onde as notificações de troca de música serão enviadas.
  public setTextChannel(channel: TextSender | TextBasedChannel | null | undefined): void {
    this.textChannel = channel && 'send' in channel ? (channel as TextSender) : null;
  }

  // Vincula o AudioPlayer da sessão a uma VoiceConnection ativa.
  public bindVoiceConnection(connection: VoiceConnection): void {
    connection.subscribe(this.player);
  }

  // Adiciona um lote de faixas à fila e inicia a reprodução imediatamente caso o player esteja ocioso.
  public async enqueueAndPlay(tracks: readonly CompactTrack[]): Promise<number> {
    if (tracks.length === 0 || this.destroyed) {
      return 0;
    }

    const isManualBatch = tracks.some((t) => t.requestedBy !== 'Autoplay');
    // Cancela agendamento/busca de autoplay caso uma adição manual chegue na fila.
    if (isManualBatch) {
      this.clearAutoplayTimer();
      this.autoplayAbortController?.abort();
      this.playedInThreadIds.clear();
      // Redefine a semente-âncora apenas quando a sessão estava ociosa; com fila ativa preserva a âncora atual.
      if (!this.currentTrack && this.queue.size === 0) {
        this.resetAutoplaySeeds(tracks[0]);
      }
    }

    for (const track of tracks) {
      this.recordHistory(track);
    }

    const added = isManualBatch
      ? this.queue.enqueueBatchBeforeAutoplay(tracks)
      : this.queue.enqueueBatch(tracks);

    if (!this.currentTrack && !this.transitioning) {
      await this.advanceToNextTrack();
    } else {
      // Se já está tocando uma música e a fila estava vazia antes, pré-carrega a nova N+1 em RAM.
      this.triggerNextTrackPrefetch();
    }

    return added;
  }

  /**
   * Consome um stream assíncrono de lotes de faixas (playlists de até 25.000 músicas):
   * - O 1º lote (1ª música) inicia a reprodução imediatamente.
   * - Os lotes seguintes entram na fila em background sem bloquear comandos ou áudio.
   */
  public async ingestTrackStream(
    stream: AsyncGenerator<CompactTrack[], void, undefined>,
  ): Promise<{ firstTrack?: CompactTrack; initialAdded: number }> {
    const controller = new AbortController();
    this.ingestAbortController = controller;
    this.ingestingPlaylistCount += 1;

    try {
      const firstIteration = await stream.next();
      if (firstIteration.done || !firstIteration.value || firstIteration.value.length === 0) {
        this.ingestingPlaylistCount = Math.max(0, this.ingestingPlaylistCount - 1);
        return { initialAdded: 0 };
      }

      const firstBatch = firstIteration.value;
      const firstTrack = firstBatch[0];
      const initialAdded = await this.enqueueAndPlay(firstBatch);

      // Continua ingerindo o restante da playlist em segundo plano até 25.000 itens.
      void (async () => {
        try {
          for await (const batch of stream) {
            if (this.destroyed || controller.signal.aborted || this.queue.remainingCapacity <= 0) {
              break;
            }
            const inserted = this.queue.enqueueBatchBeforeAutoplay(batch);
            if (inserted > 0) {
              if (!this.currentTrack && !this.transitioning) {
                // Inicia o próximo lote caso o lote inicial tenha falhado e deixado a sessão ociosa.
                await this.advanceToNextTrack();
              } else if (this.queue.size === inserted) {
                this.triggerNextTrackPrefetch();
              }
            }
          }
        } catch (err) {
          logger.warn(
            'GuildSession',
            `Ingestão em background interrompida na guild ${this.guildId}`,
            {
              error: err instanceof Error ? err.message : String(err),
            },
          );
        } finally {
          this.ingestingPlaylistCount = Math.max(0, this.ingestingPlaylistCount - 1);
          if (this.currentTrack && this.canTriggerAutoplay()) {
            this.scheduleAutoplayForTrack(this.currentTrack);
          }
        }
      })();

      return { firstTrack, initialAdded };
    } catch (err) {
      this.ingestingPlaylistCount = Math.max(0, this.ingestingPlaylistCount - 1);
      throw err;
    }
  }

  // Avança para a próxima faixa da fila, utilizando o buffer já pré-carregado em RAM quando disponível.
  public async advanceToNextTrack(forceSkipLoopTrack = false): Promise<CompactTrack | undefined> {
    if (this.destroyed) {
      return undefined;
    }
    if (this.transitioning) {
      return this.currentTrack;
    }

    this.transitioning = true;
    let isFirstAttempt = true;
    let consecutiveFailures = 0;

    try {
      while (!this.destroyed) {
        this.checkCurrentTrackSeedQualification();
        this.clearSeedQualificationTimer();
        this.clearAutoplayTimer();
        this.trackAbortController?.abort();

        let nextTrack: CompactTrack | undefined;
        if (
          isFirstAttempt &&
          !forceSkipLoopTrack &&
          this.queue.loopMode === 'track' &&
          this.currentTrack
        ) {
          nextTrack = this.currentTrack;
        } else {
          if (this.queue.loopMode === 'queue' && this.currentTrack) {
            this.queue.enqueue(this.currentTrack);
          }
          nextTrack = this.queue.dequeue();
        }
        isFirstAttempt = false;

        if (!nextTrack) {
          const seed = this.currentTrack ?? this.lastPlayedTrack;
          if (seed && this.canTriggerAutoplay()) {
            await this.maybeFillAutoplay(seed);
            nextTrack = this.queue.dequeue();
          }

          if (!nextTrack) {
            this.currentTrack = undefined;
            this.prebufferCache.clearGuild(this.guildId);
            return undefined;
          }
        }

        this.currentTrack = nextTrack;
        const controller = new AbortController();
        this.trackAbortController = controller;

        try {
          // Usa modo progressivo (Tee-Stream) apenas em partida a frio; se já estiver em RAM/disco retorna imediatamente.
          const prebuffered = await this.prebufferCache.acquire(this.guildId, nextTrack, {
            progressive: true,
          });
          if (controller.signal.aborted || this.destroyed) {
            return this.currentTrack;
          }

          const resource = createLowJitterAudioResource(prebuffered, controller.signal);
          if (this.customPlayResource) {
            this.customPlayResource(resource);
          } else {
            this.player.play(resource);
          }

          // Reinicia o contador de falhas consecutivas e marca início da reprodução para timers de qualificação/Autoplay.
          consecutiveFailures = 0;
          this.trackElapsedBeforePauseMs = 0;
          this.trackResumedAtMs = Date.now();
          this.trackPaused = false;
          this.currentTrackDiskQualified = false;
          this.lastPlayedTrack = nextTrack;
          this.recordHistory(nextTrack);
          this.recordRecentArtist(nextTrack);
          if (this.seedTracks.length === 0) {
            this.resetAutoplaySeeds(nextTrack);
          }
          this.scheduleSeedQualification(nextTrack);

          // Com a faixa N já tocando na RAM, dispara em background o pré-carregamento da faixa N+1.
          this.triggerNextTrackPrefetch();

          // Quando a fila está vazia na faixa atual, agenda o Autoplay para faltando 20s para o término.
          if (this.canTriggerAutoplay()) {
            this.scheduleAutoplayForTrack(nextTrack);
          }

          // Notifica no chat a música que começou a tocar no momento
          if (this.textChannel && 'send' in this.textChannel) {
            const sourceLabel = getSourceLabel(nextTrack.source);
            const autoplayTag = nextTrack.requestedBy === 'Autoplay' ? ' | **Autoplay**' : '';
            void this.textChannel
              .send(
                `🎶 Tocando agora: **${nextTrack.title}** — *${nextTrack.artist}* (\`${formatDuration(nextTrack.durationMs)}\`) [Origem: **${sourceLabel}**${autoplayTag}]`,
              )
              .catch(() => undefined);
          }

          return nextTrack;
        } catch (err) {
          consecutiveFailures += 1;
          logger.warn(
            'GuildSession',
            `Falha ao reproduzir "${nextTrack.title}"; pulando para a próxima.`,
            {
              error: err instanceof Error ? err.message : String(err),
              consecutiveFailures,
            },
          );

          if (consecutiveFailures >= 3) {
            this.currentTrack = undefined;
            if (this.textChannel && 'send' in this.textChannel) {
              void this.textChannel
                .send(
                  '⚠️ Reprodução interrompida após múltiplas falhas consecutivas de extração (bloqueio do YouTube ou erro de rede). As faixas restantes continuam salvas na fila.',
                )
                .catch(() => undefined);
            }
            return undefined;
          }

          if (this.queue.size === 0) {
            this.currentTrack = undefined;
            return undefined;
          }
        }
      }
      return undefined;
    } finally {
      this.transitioning = false;
    }
  }

  // Dispara em background o pré-carregamento da faixa N+1 na memória RAM e limpa faixas antigas.
  public triggerNextTrackPrefetch(): void {
    const upcoming =
      this.queue.loopMode === 'track' && this.currentTrack ? this.currentTrack : this.queue.peek(0);

    const keepIds: string[] = [];
    if (this.currentTrack) keepIds.push(this.currentTrack.id);
    if (upcoming && !keepIds.includes(upcoming.id)) keepIds.push(upcoming.id);

    void this.prebufferCache.prefetch(this.guildId, upcoming, keepIds);
  }

  // Pula a faixa atual imediatamente.
  public async skip(): Promise<CompactTrack | undefined> {
    this.trackAbortController?.abort();
    this.player.stop(true);
    return this.advanceToNextTrack(true);
  }

  // Pula diretamente para a música correspondente na fila mantendo todas as faixas puladas na fila.
  public async skipTo(query: string): Promise<CompactTrack | undefined> {
    const matched = this.queue.promoteBestMatch(query);
    if (!matched) {
      return undefined;
    }
    return this.skip();
  }

  // Pausa a reprodução atual e congela o agendamento do Autoplay.
  public pause(): boolean {
    const paused = this.player.pause(true);
    if ((paused || this.customPlayResource !== undefined) && !this.trackPaused) {
      this.trackElapsedBeforePauseMs = this.getCurrentTrackElapsedMs();
      this.trackResumedAtMs = undefined;
      this.trackPaused = true;
      this.clearAutoplayTimer();
      this.clearSeedQualificationTimer();
    }
    return paused;
  }

  // Retoma a reprodução pausada e reagenda o Autoplay com o tempo restante.
  public resume(): boolean {
    const resumed = this.player.unpause();
    if ((resumed || this.customPlayResource !== undefined) && this.trackPaused) {
      this.trackPaused = false;
      this.trackResumedAtMs = Date.now();
      if (this.currentTrack) {
        this.scheduleSeedQualification(this.currentTrack);
        if (this.canTriggerAutoplay()) {
          this.scheduleAutoplayForTrack(this.currentTrack);
        }
      }
    }
    return resumed;
  }

  // Limpa a fila e cancela ingestões de playlists em andamento sem parar a faixa atual.
  public clearQueue(): void {
    this.clearAutoplayTimer();
    this.clearSeedQualificationTimer();
    this.ingestAbortController?.abort();
    this.autoplayAbortController?.abort();
    this.queue.clear();
    if (this.currentTrack) {
      this.prebufferCache.retainOnly(this.guildId, [this.currentTrack.id]);
    } else {
      this.resetAutoplaySeeds();
      this.prebufferCache.clearGuild(this.guildId);
    }
  }

  // Para a reprodução, limpa a fila/RAM e desconecta do canal de voz (quando solicitado via /stop ou canal vazio).
  public stopAndDisconnect(): void {
    this.destroyed = true;
    this.clearAutoplayTimer();
    this.resetAutoplaySeeds();
    this.ingestAbortController?.abort();
    this.autoplayAbortController?.abort();
    this.trackAbortController?.abort();
    this.queue.clear();
    this.currentTrack = undefined;
    this.lastPlayedTrack = undefined;
    this.player.stop(true);
    this.prebufferCache.clearGuild(this.guildId);

    const conn = getVoiceConnection(this.guildId);
    if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed) {
      conn.destroy();
    }
  }
}

// Registro global de sessões ativas por servidor.
const activeSessions = new Map<string, GuildSession>();

export function getOrCreateGuildSession(guildId: string): GuildSession {
  let session = activeSessions.get(guildId);
  if (!session || session.isDestroyed) {
    session = new GuildSession(guildId);
    activeSessions.set(guildId, session);
  }
  return session;
}

export function getGuildSession(guildId: string): GuildSession | undefined {
  const session = activeSessions.get(guildId);
  return session && !session.isDestroyed ? session : undefined;
}

export function destroyGuildSession(guildId: string): void {
  const session = activeSessions.get(guildId);
  if (session) {
    session.stopAndDisconnect();
    activeSessions.delete(guildId);
  }
}

export function destroyAllGuildSessions(): void {
  for (const [guildId, session] of activeSessions.entries()) {
    session.stopAndDisconnect();
    activeSessions.delete(guildId);
  }
}
