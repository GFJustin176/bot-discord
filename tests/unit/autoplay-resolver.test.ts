import { describe, expect, it, vi } from 'vitest';
import type { CompactTrack } from '../../src/queue/track.js';
import {
  buildTrackDedupeKey,
  extractPrimaryArtistKey,
  extractVideoIdFromTrack,
  fetchAutoplayRecommendations,
} from '../../src/resolvers/autoplay-resolver.js';

function makeYoutubeTrack(videoId: string, title: string, artist = 'Artista'): CompactTrack {
  return {
    id: `yt_${videoId}`,
    source: 'youtube',
    title,
    artist,
    durationMs: 210_000,
    locator: `https://www.youtube.com/watch?v=${videoId}`,
    webpageUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

describe('autoplay-resolver (YouTube Radio Mix & Deduplicação)', () => {
  it('extrai videoId diretamente de faixas do YouTube e YouTube Music', () => {
    expect(extractVideoIdFromTrack(makeYoutubeTrack('dQw4w9WgXcQ', 'Test'))).toBe('dQw4w9WgXcQ');
    expect(
      extractVideoIdFromTrack({
        id: 'ytm_abc123XYZ',
        source: 'ytmusic',
        title: 'Faixa YTM',
        artist: 'Banda',
        durationMs: 180_000,
        locator: 'https://music.youtube.com/watch?v=abc123XYZ',
      }),
    ).toBe('abc123XYZ');
  });

  it('normaliza chaves de deduplicação removendo sufixos de clipe/áudio oficial', () => {
    const k1 = buildTrackDedupeKey({
      title: 'Tears For Fears - Everybody Wants To Rule The World (Official Video)',
      artist: 'Tears For Fears',
    });
    const k2 = buildTrackDedupeKey({
      title: 'Everybody Wants To Rule The World [Official Audio]',
      artist: 'Tears For Fears',
    });
    expect(k1).toBe(k2);
  });

  it('filtra faixa-semente, histórico e duplicatas por título/artista retornando até limit faixas', async () => {
    const seed = makeYoutubeTrack('seed123', 'Seed Song', 'Band A');
    const ndjsonLines = [
      JSON.stringify({ id: 'seed123', title: 'Seed Song', artist: 'Band A', duration: 200 }),
      JSON.stringify({ id: 'hist456', title: 'Already Played', artist: 'Band B', duration: 190 }),
      JSON.stringify({
        id: 'rec1',
        title: 'Next Hit (Official Video)',
        artist: 'Band C',
        duration: 215,
      }),
      JSON.stringify({
        id: 'rec1_alt',
        title: 'Next Hit [Lyrics]',
        artist: 'Band C',
        duration: 216,
      }),
      JSON.stringify({ id: 'rec2', title: 'Another Track', artist: 'Band D', duration: 180 }),
      JSON.stringify({ id: 'rec3', title: 'Third Track', artist: 'Band E', duration: 240 }),
    ];

    async function* fakeLineStream(): AsyncGenerator<string, void, undefined> {
      for (const line of ndjsonLines) {
        yield line;
      }
    }

    const mixStreamFactory = vi.fn(() => fakeLineStream());
    const results = await fetchAutoplayRecommendations(seed, {
      limit: 2,
      excludeIds: new Set(['yt_hist456']),
      excludeKeys: new Set([buildTrackDedupeKey({ title: 'Already Played', artist: 'Band B' })]),
      mixLineStreamFactory: mixStreamFactory,
    });

    expect(mixStreamFactory).toHaveBeenCalledWith(
      'https://www.youtube.com/watch?v=seed123&list=RDseed123',
      undefined,
    );
    expect(results).toHaveLength(2);
    expect(results[0]?.id).toBe('yt_rec1');
    expect(results[0]?.requestedBy).toBe('Autoplay');
    expect(results[1]?.id).toBe('yt_rec2');
  });

  it('resolve semente do Spotify via YouTube Music antes de consultar o Mix RD<videoId>', async () => {
    const spotifySeed: CompactTrack = {
      id: 'sp_7ouMYWpwJ422jRcDASZB7P',
      source: 'spotify',
      title: 'Knights of Cydonia',
      artist: 'Muse',
      durationMs: 366_000,
      locator: 'Muse - Knights of Cydonia audio',
    };

    const resolveSeedSpy = vi.fn(async () => ({
      id: 'ytm_G_sBOsh-vyI',
      source: 'ytmusic' as const,
      title: 'Knights of Cydonia',
      artist: 'Muse',
      durationMs: 366_000,
      locator: 'https://music.youtube.com/watch?v=G_sBOsh-vyI',
    }));

    async function* fakeMixStream(): AsyncGenerator<string, void, undefined> {
      yield JSON.stringify({
        id: 'G_sBOsh-vyI',
        title: 'Knights of Cydonia',
        artist: 'Muse',
        duration: 366,
      });
      yield JSON.stringify({
        id: 'w8KQmps-Sog',
        title: 'Uprising',
        artist: 'Muse',
        duration: 304,
      });
    }

    const mixStreamFactory = vi.fn(() => fakeMixStream());
    const results = await fetchAutoplayRecommendations(spotifySeed, {
      limit: 5,
      resolveSeedTrack: resolveSeedSpy,
      mixLineStreamFactory: mixStreamFactory,
    });

    expect(resolveSeedSpy).toHaveBeenCalledWith(
      'Muse - Knights of Cydonia audio',
      'ytmusic',
      'Autoplay',
      undefined,
    );
    expect(mixStreamFactory).toHaveBeenCalledWith(
      'https://www.youtube.com/watch?v=G_sBOsh-vyI&list=RDG_sBOsh-vyI',
      undefined,
    );
    expect(results).toHaveLength(1);
    expect(results[0]?.title).toBe('Uprising');
    expect(results[0]?.source).toBe('ytmusic');
  });

  it('substitui faixas do Autoplay nas 4 categorias da blacklist pela versão normal da música', async () => {
    const seed = makeYoutubeTrack('seed_bl', 'Original Phonk', 'Artist A');
    const ndjsonLines = [
      JSON.stringify({
        id: 'v_slowed',
        title: 'Track One (Slowed)',
        artist: 'Artist B',
        duration: 130,
      }),
      JSON.stringify({
        id: 'v_slowed_int',
        title: 'Track Two (Ultra Slowed + Reverb)',
        artist: 'Artist C',
        duration: 165,
      }),
      JSON.stringify({
        id: 'v_speed',
        title: 'Track Three (Sped Up)',
        artist: 'Artist D',
        duration: 105,
      }),
      JSON.stringify({
        id: 'v_speed_int',
        title: 'Track Four (Super Speed Up)',
        artist: 'Artist E',
        duration: 95,
      }),
      JSON.stringify({
        id: 'v_super_slowed_only_allowed',
        title: 'Track Five (Normal)',
        artist: 'Artist F',
        duration: 180,
      }),
    ];

    async function* fakeMixStream(): AsyncGenerator<string, void, undefined> {
      for (const line of ndjsonLines) {
        yield line;
      }
    }

    const resolveNormalSpy = vi.fn(async (query: string) => ({
      id: `yt_norm_${query.slice(0, 8)}`,
      source: 'youtube' as const,
      title: query.includes(' - ') ? (query.split(' - ')[1] ?? query) : query,
      artist: query.includes(' - ') ? (query.split(' - ')[0] ?? 'Artista') : 'Artista',
      durationMs: 180_000,
      locator: `https://www.youtube.com/watch?v=norm_${query.length}`,
      requestedBy: 'Autoplay',
    }));

    // Com todas as 4 categorias bloqueadas, todas as variantes são trocadas pelas versões normais.
    const results = await fetchAutoplayRecommendations(seed, {
      limit: 5,
      blacklist: ['slowed', 'slowed_intensificado', 'speed_up', 'speed_up_intensificado'],
      resolveSeedTrack: resolveNormalSpy,
      mixLineStreamFactory: () => fakeMixStream(),
    });

    expect(resolveNormalSpy).toHaveBeenCalledTimes(4);
    expect(resolveNormalSpy.mock.calls.map((c) => c[0])).toEqual([
      'Artist B - Track One',
      'Artist C - Track Two',
      'Artist D - Track Three',
      'Artist E - Track Four',
    ]);
    expect(results).toHaveLength(5);
    expect(results.map((r) => r.title)).toEqual([
      'Track One',
      'Track Two',
      'Track Three',
      'Track Four',
      'Track Five (Normal)',
    ]);

    // Com apenas 'slowed' na blacklist, 'Ultra Slowed' não é bloqueada.
    const resolveOnlySlowedSpy = vi.fn(resolveNormalSpy);
    const onlySlowedResults = await fetchAutoplayRecommendations(seed, {
      limit: 5,
      blacklist: ['slowed'],
      resolveSeedTrack: resolveOnlySlowedSpy,
      mixLineStreamFactory: () => fakeMixStream(),
    });

    expect(resolveOnlySlowedSpy).toHaveBeenCalledTimes(1);
    expect(resolveOnlySlowedSpy.mock.calls[0]?.[0]).toBe('Artist B - Track One');
    expect(onlySlowedResults[0]?.title).toBe('Track One');
    expect(onlySlowedResults[1]?.title).toBe('Track Two (Ultra Slowed + Reverb)');
  });

  it('unifica chaves de deduplicação entre canais de gravadora/letra e Topic (ignorando ft. e acentos)', () => {
    expect(
      buildTrackDedupeKey({ title: 'Matuê - A Morte do Autotune 💔', artist: '30PRAUM' }),
    ).toBe(buildTrackDedupeKey({ title: 'A Morte do Autotune', artist: 'Matuê - Topic' }));

    expect(
      buildTrackDedupeKey({ title: 'Matuê - Gorilla Roxo (Lyrics/Letra)', artist: 'Xeulitzy' }),
    ).toBe(buildTrackDedupeKey({ title: 'Matuê - Gorilla Roxo', artist: '30PRAUM' }));

    expect(
      buildTrackDedupeKey({
        title: 'Matuê - Imagina esse Cenário ft. Veigh',
        artist: '30PRAUM',
      }),
    ).toBe(buildTrackDedupeKey({ title: 'Imagina esse Cenario', artist: 'Matuê - Topic' }));

    expect(buildTrackDedupeKey({ title: 'Matuê - 1993', artist: '30PRAUM' })).toBe(
      buildTrackDedupeKey({ title: '1993', artist: 'Matuê - Topic' }),
    );

    expect(
      extractPrimaryArtistKey({ title: 'Matuê, Teto & WIU - VAMPiro', artist: '30PRAUM' }),
    ).toBe('matue');
    expect(
      extractPrimaryArtistKey({
        title: 'Juice WRLD - Lucid Dreams (Official Music Video)',
        artist: 'Lyrical Lemonade',
      }),
    ).toBe('juice wrld');
  });

  it('prioriza artistas distintos da semente e da janela recente, usando mesmo artista apenas como fallback', async () => {
    const seed = makeYoutubeTrack('seed_matue', 'Matuê - Kenny G', '30PRAUM');
    const ndjsonLines = [
      JSON.stringify({ id: 'm1', title: 'Matuê - 777-666', artist: '30PRAUM', duration: 180 }),
      JSON.stringify({
        id: 'm2',
        title: 'Matuê, Teto & WIU - VAMPiro',
        artist: '30PRAUM',
        duration: 190,
      }),
      JSON.stringify({
        id: 'm3',
        title: 'Xamã - Luxúria feat. Matuê',
        artist: 'Bagua Records',
        duration: 185,
      }),
      JSON.stringify({ id: 't1', title: 'Teto - Paypal', artist: '30PRAUM', duration: 160 }),
      JSON.stringify({
        id: 'w1',
        title: 'WIU - Coração de Gelo',
        artist: '30PRAUM',
        duration: 170,
      }),
      JSON.stringify({ id: 'v1', title: 'VEIGH - Novo Balanço', artist: 'VEIGH', duration: 175 }),
    ];

    async function* fakeMix(): AsyncGenerator<string, void, undefined> {
      for (const line of ndjsonLines) {
        yield line;
      }
    }

    // Com Matuê (semente) e Teto (recente) excluídos, escolhe WIU e VEIGH sem repetir artista.
    const diversified = await fetchAutoplayRecommendations(seed, {
      limit: 2,
      excludeArtists: new Set(['teto']),
      mixLineStreamFactory: () => fakeMix(),
    });
    expect(diversified.map((t) => t.id)).toEqual(['yt_w1', 'yt_v1']);

    // Quando o Mix contém apenas faixas do mesmo artista, recorre ao fallback em vez de retornar vazio.
    async function* singleArtistMix(): AsyncGenerator<string, void, undefined> {
      yield JSON.stringify({
        id: 'm1',
        title: 'Matuê - 777-666',
        artist: '30PRAUM',
        duration: 180,
      });
    }
    const fallback = await fetchAutoplayRecommendations(seed, {
      limit: 1,
      mixLineStreamFactory: () => singleArtistMix(),
    });
    expect(fallback.map((t) => t.id)).toEqual(['yt_m1']);
  });
});
