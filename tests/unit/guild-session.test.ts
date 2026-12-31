import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PrebufferCache } from '../../src/audio/prebuffer-cache.js';
import {
  type GuildAutoplayStore,
  createGuildAutoplayStore,
} from '../../src/config/guild-settings.js';
import { GuildSession } from '../../src/queue/guild-session.js';
import type { CompactTrack } from '../../src/queue/track.js';

function createMemoryAutoplayStore(): GuildAutoplayStore {
  const map = new Map<string, boolean>();
  const blacklists = new Map<
    string,
    ('slowed' | 'slowed_intensificado' | 'speed_up' | 'speed_up_intensificado')[]
  >();
  return {
    getAutoplay: (guildId) => map.get(guildId) ?? false,
    setAutoplay: (guildId, enabled) => {
      map.set(guildId, enabled);
    },
    getAutoplayBlacklist: (guildId) => [...(blacklists.get(guildId) ?? [])],
    setAutoplayBlacklist: (guildId, categories) => {
      blacklists.set(guildId, [...categories]);
    },
  };
}

function makeTrack(id: string): CompactTrack {
  return {
    id,
    source: 'youtube',
    title: `Faixa ${id}`,
    artist: 'Artista',
    durationMs: 120_000,
    locator: `https://www.youtube.com/watch?v=${id}`,
  };
}

describe('GuildSession (Orquestração de Fila, Pré-Buffer N/N+1 e Permanência em Voz)', () => {
  it('inicia reprodução da 1ª música e pré-carrega automaticamente a faixa N+1 na RAM', async () => {
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00]);
    const loadedIds: string[] = [];

    const cache = new PrebufferCache(25 * 1024 * 1024, async (track) => {
      loadedIds.push(track.id);
      return { mode: 'ram', buffer: webmBytes };
    });

    const playResourceSpy = vi.fn();
    const session = new GuildSession('guild_test', 25_000, cache, playResourceSpy);

    const t1 = makeTrack('1');
    const t2 = makeTrack('2');

    await session.enqueueAndPlay([t1, t2]);

    expect(session.nowPlaying?.id).toBe('1');
    expect(session.queue.size).toBe(1);
    expect(playResourceSpy).toHaveBeenCalledTimes(1);

    // Aguarda microtask do prefetch da faixa N+1 (t2).
    await new Promise((r) => setTimeout(r, 20));
    expect(loadedIds).toContain('1');
    expect(loadedIds).toContain('2');
    expect(cache.getCachedTrackIds('guild_test')).toEqual(['1', '2']);
  });

  it('mantém a sessão viva quando a fila termina (sem desconectar do canal de voz)', async () => {
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    const cache = new PrebufferCache(25 * 1024 * 1024, async () => ({
      mode: 'ram',
      buffer: webmBytes,
    }));

    const session = new GuildSession('guild_idle', 25_000, cache, vi.fn());
    await session.enqueueAndPlay([makeTrack('unica')]);
    expect(session.nowPlaying?.id).toBe('unica');

    // Simula fim natural da faixa sem mais itens na fila.
    await session.advanceToNextTrack();
    expect(session.nowPlaying).toBeUndefined();
    expect(session.isDestroyed).toBe(false);
    expect(cache.getCachedTrackIds('guild_idle')).toEqual([]);
  });

  it('aguarda faltarem 20s para o fim da faixa avulsa antes de acionar autoplay (1 faixa) e permite /play manual antes ou depois', async () => {
    vi.useFakeTimers();
    try {
      const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
      const loadedIds: string[] = [];
      const cache = new PrebufferCache(25 * 1024 * 1024, async (track) => {
        loadedIds.push(track.id);
        return { mode: 'ram', buffer: webmBytes };
      });

      const recommended: CompactTrack = { ...makeTrack('rec_1'), requestedBy: 'Autoplay' };
      const autoplaySpy = vi.fn(async () => [recommended]);
      const session = new GuildSession(
        'guild_ap_single',
        25_000,
        cache,
        vi.fn(),
        autoplaySpy,
        createMemoryAutoplayStore(),
      );
      session.setAutoplay(true);

      // Faixa de 60s: autoplay não dispara imediatamente ao iniciar.
      await session.enqueueAndPlay([
        { ...makeTrack('single_1'), durationMs: 60_000, artist: 'Matuê' },
      ]);
      await vi.advanceTimersByTimeAsync(39_000);
      expect(autoplaySpy).not.toHaveBeenCalled();
      expect(session.queue.size).toBe(0);

      // Ao pausar por 30s, o timer permanece congelado e não dispara.
      session.pause();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(autoplaySpy).not.toHaveBeenCalled();

      // Ao retomar, faltam 21s; após 1s (faltando 20s para acabar) o autoplay adiciona 1 faixa e pré-carrega.
      session.resume();
      await vi.advanceTimersByTimeAsync(1_100);

      expect(autoplaySpy).toHaveBeenCalledTimes(1);
      expect(autoplaySpy.mock.calls[0]?.[0].id).toBe('single_1');
      expect(autoplaySpy.mock.calls[0]?.[1]?.limit).toBe(1);
      expect(autoplaySpy.mock.calls[0]?.[1]?.excludeArtists?.has('matue')).toBe(true);
      expect(session.queue.size).toBe(1);
      expect(session.queue.peek(0)?.id).toBe('rec_1');
      expect(loadedIds).toContain('rec_1');

      // Se o usuário adicionar uma faixa manual mesmo nos 20s finais, ela entra na frente da faixa do Autoplay.
      await session.enqueueAndPlay([{ ...makeTrack('user_late'), requestedBy: 'user_1' }]);
      expect(session.queue.getPage(1, 10).items.map((t) => t.id)).toEqual(['user_late', 'rec_1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancela agendamento de autoplay quando usuário adiciona música antes dos 20s finais', async () => {
    vi.useFakeTimers();
    try {
      const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
      const cache = new PrebufferCache(25 * 1024 * 1024, async () => ({
        mode: 'ram',
        buffer: webmBytes,
      }));
      const autoplaySpy = vi.fn(async () => [{ ...makeTrack('ap_1'), requestedBy: 'Autoplay' }]);
      const session = new GuildSession(
        'guild_ap_cancel',
        25_000,
        cache,
        vi.fn(),
        autoplaySpy,
        createMemoryAutoplayStore(),
      );
      session.setAutoplay(true);

      await session.enqueueAndPlay([{ ...makeTrack('s1'), durationMs: 60_000 }]);
      await vi.advanceTimersByTimeAsync(10_000);

      await session.enqueueAndPlay([{ ...makeTrack('s2'), durationMs: 60_000, requestedBy: 'u1' }]);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(autoplaySpy).not.toHaveBeenCalled();
      expect(session.queue.peek(0)?.id).toBe('s2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('aguarda o fim da playlist e usa a última faixa tocada como semente do autoplay', async () => {
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    const cache = new PrebufferCache(25 * 1024 * 1024, async () => ({
      mode: 'ram',
      buffer: webmBytes,
    }));

    const autoplaySpy = vi.fn(async (seed: CompactTrack) => [
      { ...makeTrack(`after_${seed.id}`), requestedBy: 'Autoplay' },
    ]);
    const session = new GuildSession(
      'guild_ap_playlist',
      25_000,
      cache,
      vi.fn(),
      autoplaySpy,
      createMemoryAutoplayStore(),
    );
    session.setAutoplay(true);

    await session.enqueueAndPlay([
      { ...makeTrack('pl_1'), durationMs: 15_000 },
      { ...makeTrack('pl_2'), durationMs: 15_000 },
    ]);
    await new Promise((r) => setTimeout(r, 20));

    // Ainda há faixa da playlist na fila (pl_2); autoplay não deve disparar antecipadamente.
    expect(autoplaySpy).not.toHaveBeenCalled();

    // Avança para a última música da playlist (pl_2, <= 20s). Agora a fila fica vazia e dispara imediatamente.
    await session.advanceToNextTrack();
    await new Promise((r) => setTimeout(r, 30));

    expect(session.nowPlaying?.id).toBe('pl_2');
    expect(autoplaySpy).toHaveBeenCalledTimes(1);
    expect(autoplaySpy.mock.calls[0]?.[0].id).toBe('pl_2');
    expect(session.queue.peek(0)?.id).toBe('after_pl_2');
  });

  it('respeita exclusão de histórico entre lotes consecutivos e não dispara quando loop está ativo', async () => {
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    const cache = new PrebufferCache(25 * 1024 * 1024, async () => ({
      mode: 'ram',
      buffer: webmBytes,
    }));

    const autoplaySpy = vi.fn(async () => [{ ...makeTrack('rec_loop'), requestedBy: 'Autoplay' }]);
    const session = new GuildSession(
      'guild_ap_loop',
      25_000,
      cache,
      vi.fn(),
      autoplaySpy,
      createMemoryAutoplayStore(),
    );
    session.queue.setLoopMode('track');
    session.setAutoplay(true);

    await session.enqueueAndPlay([{ ...makeTrack('base'), durationMs: 15_000 }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(autoplaySpy).not.toHaveBeenCalled();

    // Desativa loop e reativa autoplay para verificar histórico passado nas exclusões.
    session.queue.setLoopMode('off');
    session.setAutoplay(true);
    await new Promise((r) => setTimeout(r, 20));

    expect(autoplaySpy).toHaveBeenCalledTimes(1);
    const callOpts = autoplaySpy.mock.calls[0]?.[1];
    expect(callOpts?.excludeIds?.has('base')).toBe(true);
  });

  it('persiste o estado de autoplay por servidor após desconexão e reinicialização', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'bot-discord-settings-'));
    const settingsFile = path.join(tempDir, 'guild-settings.json');

    try {
      const store1 = createGuildAutoplayStore(settingsFile);
      const cache = new PrebufferCache(25 * 1024 * 1024, async () => ({
        mode: 'ram',
        buffer: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      }));

      // Ao entrar pela primeira vez no servidor, autoplay deve iniciar desativado.
      const session1 = new GuildSession(
        'guild_persist_1',
        25_000,
        cache,
        vi.fn(),
        undefined,
        store1,
      );
      const otherGuild = new GuildSession(
        'guild_persist_2',
        25_000,
        cache,
        vi.fn(),
        undefined,
        store1,
      );
      expect(session1.autoplay).toBe(false);
      expect(otherGuild.autoplay).toBe(false);

      // Ao ativar e encerrar a sessão (stop / canal vazio), a preferência deve persistir.
      session1.setAutoplay(true);
      session1.stopAndDisconnect();

      // Simula nova sessão após reconexão ou reinício completo do bot lendo do mesmo arquivo.
      const store2 = createGuildAutoplayStore(settingsFile);
      const sessionAfterRestart = new GuildSession(
        'guild_persist_1',
        25_000,
        cache,
        vi.fn(),
        undefined,
        store2,
      );
      const otherAfterRestart = new GuildSession(
        'guild_persist_2',
        25_000,
        cache,
        vi.fn(),
        undefined,
        store2,
      );

      expect(sessionAfterRestart.autoplay).toBe(true);
      expect(otherAfterRestart.autoplay).toBe(false);

      // Ao desativar explicitamente, a nova preferência também persiste.
      sessionAfterRestart.setAutoplay(false);
      const store3 = createGuildAutoplayStore(settingsFile);
      const sessionDisabled = new GuildSession(
        'guild_persist_1',
        25_000,
        cache,
        vi.fn(),
        undefined,
        store3,
      );
      expect(sessionDisabled.autoplay).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('inicia reprodução do lote seguinte se o primeiro lote falhar e deixar a sessão ociosa', async () => {
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    const cache = new PrebufferCache(25 * 1024 * 1024, async (track) => {
      if (track.id === 't1') {
        throw new Error('Buffer de áudio vazio');
      }
      return { mode: 'ram', buffer: webmBytes };
    });

    const playResourceSpy = vi.fn();
    const session = new GuildSession(
      'guild_stream_recover',
      25_000,
      cache,
      playResourceSpy,
      undefined,
      createMemoryAutoplayStore(),
    );

    async function* fakeStream(): AsyncGenerator<CompactTrack[], void, undefined> {
      yield [makeTrack('t1')];
      await new Promise((r) => setTimeout(r, 30));
      yield [makeTrack('t2'), makeTrack('t3')];
    }

    await session.ingestTrackStream(fakeStream());
    expect(session.nowPlaying).toBeUndefined();

    await new Promise((r) => setTimeout(r, 60));

    expect(session.nowPlaying?.id).toBe('t2');
    expect(playResourceSpy).toHaveBeenCalledTimes(1);
    expect(session.queue.size).toBe(1);
    expect(session.queue.peek(0)?.id).toBe('t3');
  });

  it('pula para a faixa correspondente via skipTo mantendo todas as músicas puladas na fila (mesmo com shuffle)', async () => {
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    const cache = new PrebufferCache(25 * 1024 * 1024, async () => ({
      mode: 'ram',
      buffer: webmBytes,
    }));

    const session = new GuildSession(
      'guild_skipto',
      25_000,
      cache,
      vi.fn(),
      undefined,
      createMemoryAutoplayStore(),
    );

    const tracks: CompactTrack[] = [
      { ...makeTrack('1'), title: 'Primeira', artist: 'Artista 1' },
      { ...makeTrack('2'), title: 'Segunda', artist: 'Artista 2' },
      { ...makeTrack('3'), title: 'Terceira', artist: 'Artista 3' },
      { ...makeTrack('4'), title: 'Brega Assumptions', artist: 'DJ Nolotil' },
      { ...makeTrack('5'), title: 'Quinta', artist: 'Artista 5' },
    ];

    await session.enqueueAndPlay(tracks);
    session.queue.shuffle();

    const remainingBeforeIds = session.queue.getPage(1, 10).items.map((t) => t.id);
    expect(remainingBeforeIds).toHaveLength(4);

    // Busca sem correspondência não altera faixa atual nem fila.
    expect(await session.skipTo('Inexistente XYZ')).toBeUndefined();
    expect(session.nowPlaying?.id).toBe('1');
    expect(session.queue.getPage(1, 10).items.map((t) => t.id)).toEqual(remainingBeforeIds);

    // Pula para a faixa correspondente sem descartar nenhuma das demais da fila embaralhada.
    const jumped = await session.skipTo('brega dj nolotil');
    expect(jumped?.id).toBe('4');
    expect(session.nowPlaying?.id).toBe('4');

    const remainingAfterIds = session.queue.getPage(1, 10).items.map((t) => t.id);
    expect(remainingAfterIds).toEqual(remainingBeforeIds.filter((id) => id !== '4'));
  });

  it('persiste blacklist do autoplay por servidor e a aplica somente ao autoplay (nunca a /play manual)', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'bot-discord-blacklist-'));
    const settingsFile = path.join(tempDir, 'guild-settings.json');

    try {
      const cache = new PrebufferCache(25 * 1024 * 1024, async () => ({
        mode: 'ram',
        buffer: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      }));
      const autoplaySpy = vi.fn(async () => [makeTrack('rec_bl')]);
      const store1 = createGuildAutoplayStore(settingsFile);
      const session1 = new GuildSession('guild_bl', 25_000, cache, vi.fn(), autoplaySpy, store1);

      expect(session1.blacklist).toEqual([]);
      session1.updateBlacklist('add', 'slowed');
      session1.updateBlacklist('add', 'speed_up_intensificado');
      session1.setAutoplay(true);

      // Faixa manual com "(Slowed)" (<= 20s para disparar autoplay imediatamente) entra normalmente sem bloqueio.
      const manualSlowed: CompactTrack = {
        ...makeTrack('manual_slowed'),
        title: 'HYPNOTIC (Slowed)',
        durationMs: 15_000,
      };
      await session1.enqueueAndPlay([manualSlowed]);
      await new Promise((r) => setTimeout(r, 30));

      expect(session1.nowPlaying?.title).toBe('HYPNOTIC (Slowed)');
      expect(autoplaySpy).toHaveBeenCalledTimes(1);
      expect(autoplaySpy.mock.calls[0]?.[1]?.blacklist).toEqual([
        'slowed',
        'speed_up_intensificado',
      ]);

      // Reinicialização preserva blacklist configurada para o servidor.
      session1.stopAndDisconnect();
      const store2 = createGuildAutoplayStore(settingsFile);
      const sessionAfterRestart = new GuildSession(
        'guild_bl',
        25_000,
        cache,
        vi.fn(),
        autoplaySpy,
        store2,
      );
      expect(sessionAfterRestart.blacklist).toEqual(['slowed', 'speed_up_intensificado']);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('qualifica sementes apenas após 15% de escuta efetiva e preserva primeSeedTrack ao rotacionar > 12 sementes', async () => {
    vi.useFakeTimers();
    try {
      const cache = new PrebufferCache(25 * 1024 * 1024, async () => ({
        mode: 'ram',
        buffer: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      }));
      const autoplaySpy = vi.fn(async () => [{ ...makeTrack('ap_out'), requestedBy: 'Autoplay' }]);
      const session = new GuildSession(
        'guild_rythm_seeds',
        25_000,
        cache,
        vi.fn(),
        autoplaySpy,
        createMemoryAutoplayStore(),
      );
      session.setAutoplay(true);

      // 1ª faixa define primeSeedTrack imediatamente.
      const prime = { ...makeTrack('seed_prime'), durationMs: 100_000 };
      const skippedEarly = { ...makeTrack('skip_early'), durationMs: 100_000 };
      const qualified = { ...makeTrack('qual_ok'), durationMs: 100_000 };

      await session.enqueueAndPlay([prime, skippedEarly, qualified]);
      expect(session.primeSeed?.id).toBe('seed_prime');
      expect(session.autoplaySeeds.map((t) => t.id)).toEqual(['seed_prime']);

      // Avança para skip_early e pula com apenas 5s (< 15% de 100s): NÃO entra em seedTracks.
      await session.skip();
      expect(session.nowPlaying?.id).toBe('skip_early');
      await vi.advanceTimersByTimeAsync(5_000);
      await session.skip();
      expect(session.autoplaySeeds.map((t) => t.id)).toEqual(['seed_prime']);

      // Na faixa qual_ok, pausa após 10s e permanece pausada 20s (não deve qualificar enquanto pausada).
      expect(session.nowPlaying?.id).toBe('qual_ok');
      await vi.advanceTimersByTimeAsync(10_000);
      session.pause();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(session.autoplaySeeds.map((t) => t.id)).toEqual(['seed_prime']);

      // Retoma e completa 15s efetivos: agora qualifica e entra em seedTracks.
      session.resume();
      await vi.advanceTimersByTimeAsync(5_200);
      expect(session.autoplaySeeds.map((t) => t.id)).toEqual(['seed_prime', 'qual_ok']);

      // Enfileira mais 12 faixas e ouve >= 15% de cada uma: janela trava em 12 e mantém seed_prime!
      const extraTracks = Array.from({ length: 12 }, (_, idx) => ({
        ...makeTrack(`extra_${idx + 1}`),
        durationMs: 100_000,
      }));
      await session.enqueueAndPlay(extraTracks);

      for (let i = 0; i < extraTracks.length; i += 1) {
        await session.skip();
        await vi.advanceTimersByTimeAsync(16_000);
      }

      expect(session.primeSeed?.id).toBe('seed_prime');
      expect(session.autoplaySeeds).toHaveLength(12);
      expect(session.autoplaySeeds[0]?.id).toBe('seed_prime');
      expect(session.autoplaySeeds.some((t) => t.id === 'qual_ok')).toBe(false);
      expect(session.autoplaySeeds.some((t) => t.id === 'extra_12')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
