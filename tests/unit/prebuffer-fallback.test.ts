import { describe, expect, it, vi } from 'vitest';
import { defaultYtDlpRamLoader } from '../../src/audio/prebuffer-cache.js';
import type { CompactTrack } from '../../src/queue/track.js';
import {
  type ProcessRunOptions,
  isYoutubeAuthError,
  runProcessProgressive,
  runProcessToBuffer,
  runYtDlpWithCookiePriority,
} from '../../src/utils/process-runner.js';

describe('defaultYtDlpRamLoader Fallback (Vídeo Indisponível na URL Direta)', () => {
  it('recorre à busca por texto quando a URL direta falha com erro de vídeo indisponível', async () => {
    const track: CompactTrack = {
      id: 'ytm_HydkjjDNTmY',
      source: 'ytmusic',
      title: 'Jane!',
      artist: 'The Long Faces',
      durationMs: 187_000,
      locator: 'https://music.youtube.com/watch?v=HydkjjDNTmY',
    };

    const targetCalls: string[] = [];
    const fakeRunner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      const target = args[args.length - 1] ?? '';
      targetCalls.push(target);
      if (target.includes('HydkjjDNTmY')) {
        throw new Error(
          'Subprocesso finalizou com código 1: ERROR: [youtube] HydkjjDNTmY: Video unavailable',
        );
      }
      return Buffer.from([0x1a, 0x45, 0xdf, 0xa3]); // buffer webm valido
    });

    const result = await defaultYtDlpRamLoader(
      track,
      25 * 1024 * 1024,
      new AbortController().signal,
      fakeRunner,
    );

    expect(result.mode).toBe('ram');
    expect(targetCalls).toHaveLength(2);
    expect(targetCalls[0]).toBe('https://music.youtube.com/watch?v=HydkjjDNTmY');
    expect(targetCalls[1]).toContain('The Long Faces - Jane!');
  });

  it('recorre à busca limpa sem sufixo audio quando busca do Spotify retorna buffer vazio', async () => {
    const track: CompactTrack = {
      id: 'sp_brega',
      source: 'spotify',
      title: 'BREGA ASSUMPTIONS',
      artist: 'DJ NOLOTIL,\u00a0Mc Gw',
      durationMs: 89_000,
      locator: 'DJ NOLOTIL,\u00a0Mc Gw - BREGA ASSUMPTIONS audio',
    };

    const targetCalls: string[] = [];
    const fakeRunner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      const target = args[args.length - 1] ?? '';
      targetCalls.push(target);
      if (target.endsWith(' audio')) {
        return Buffer.alloc(0);
      }
      return Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    });

    const result = await defaultYtDlpRamLoader(
      track,
      25 * 1024 * 1024,
      new AbortController().signal,
      fakeRunner,
    );

    expect(result.mode).toBe('ram');
    expect(targetCalls.length).toBeGreaterThanOrEqual(2);
    const fallbackTarget = targetCalls[targetCalls.length - 1] ?? '';
    expect(fallbackTarget.startsWith('ytsearch1:')).toBe(true);
    expect(fallbackTarget).not.toContain('\u00a0');
    expect(fallbackTarget).not.toMatch(/\baudio$/);
    expect(fallbackTarget).toContain('BREGA ASSUMPTIONS');
  });

  it('filtra variantes (slowed, sped up, etc.) e faixa de duração na busca do Spotify', async () => {
    const track: CompactTrack = {
      id: 'sp_hypnotic',
      source: 'spotify',
      title: 'HYPNOTIC',
      artist: 'ATLXS',
      durationMs: 99_000,
      locator: 'ATLXS - HYPNOTIC',
    };

    const calls: Array<{ args: readonly string[]; options?: ProcessRunOptions }> = [];
    const fakeRunner = vi.fn(
      async (_cmd: string, args: readonly string[], options?: ProcessRunOptions) => {
        calls.push({ args, options });
        return Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
      },
    );

    const result = await defaultYtDlpRamLoader(
      track,
      25 * 1024 * 1024,
      new AbortController().signal,
      fakeRunner,
    );

    expect(result.mode).toBe('ram');
    expect(calls).toHaveLength(1);
    const args = calls[0]?.args ?? [];
    expect(args[args.length - 1]).toBe('ytsearch5:ATLXS - HYPNOTIC');
    expect(args).toContain('--max-downloads');
    expect(args).toContain('--match-filter');
    const filterExpr = args[args.indexOf('--match-filter') + 1] ?? '';
    expect(filterExpr).toContain('duration >= 74 & duration <= 124');
    expect(filterExpr).toContain('!~=?');
    expect(filterExpr).toContain('\\bslowed\\b');
    expect(calls[0]?.options?.acceptedExitCodes).toEqual([0, 101]);
  });

  it('rejeita ultra/super slowed quando apenas slowed foi pedido e exige o qualificador quando especificado', async () => {
    const onlySlowed: CompactTrack = {
      id: 'sp_only_slowed',
      source: 'spotify',
      title: 'HYPNOTIC (Slowed)',
      artist: 'ATLXS',
      durationMs: 111_000,
      locator: 'ATLXS - HYPNOTIC (Slowed)',
    };
    const superSlowed: CompactTrack = {
      id: 'sp_super_slowed',
      source: 'spotify',
      title: 'HYPNOTIC (Super Slowed)',
      artist: 'ATLXS',
      durationMs: 118_000,
      locator: 'ATLXS - HYPNOTIC (Super Slowed)',
    };

    const calls: string[][] = [];
    const fakeRunner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      calls.push([...args]);
      return Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    });

    await defaultYtDlpRamLoader(
      onlySlowed,
      25 * 1024 * 1024,
      new AbortController().signal,
      fakeRunner,
    );
    await defaultYtDlpRamLoader(
      superSlowed,
      25 * 1024 * 1024,
      new AbortController().signal,
      fakeRunner,
    );

    const onlySlowedFilter = calls[0]?.[calls[0].indexOf('--match-filter') + 1] ?? '';
    expect(onlySlowedFilter).toContain('title ~= "(?i)\\bslowed\\b"');
    expect(onlySlowedFilter).toContain('ultra|super|extreme|mega');

    const superSlowedFilter = calls[1]?.[calls[1].indexOf('--match-filter') + 1] ?? '';
    expect(superSlowedFilter).toContain('title ~= "(?i)\\bsuper\\b"');
    expect(superSlowedFilter).toContain('title ~= "(?i)\\bslowed\\b"');
    expect(superSlowedFilter).toContain('ultra|extreme|mega');
    expect(superSlowedFilter).toContain('duration >= 93 & duration <= 143');
  });

  it('runProcessToBuffer aceita códigos de saída configurados (como 101 do --max-downloads)', async () => {
    const buf = await runProcessToBuffer(
      process.execPath,
      ['-e', 'process.stdout.write("ok"); process.exit(101);'],
      { acceptedExitCodes: [0, 101] },
    );
    expect(buf.toString('utf-8')).toBe('ok');
  });

  it('prioriza --no-cookies e recorre a cookies apenas em erro de autenticação do YouTube', async () => {
    expect(isYoutubeAuthError(new Error('Sign in to confirm you are not a bot'))).toBe(true);
    expect(isYoutubeAuthError(new Error('Requested format is not available'))).toBe(false);

    const authCalls: string[][] = [];
    const authRunner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      authCalls.push([...args]);
      if (args.includes('--no-cookies')) {
        throw new Error('ERROR: Sign in to confirm your age');
      }
      return Buffer.from('ok-auth');
    });

    const authRes = await runYtDlpWithCookiePriority(
      'yt-dlp',
      ['https://youtube.com/watch?v=age123'],
      ['--cookies', 'cookies.txt'],
      {},
      authRunner,
    );
    expect(authRes.toString('utf-8')).toBe('ok-auth');
    expect(authCalls).toHaveLength(2);
    expect(authCalls[0]).toContain('--no-cookies');
    expect(authCalls[1]).toContain('--cookies');

    // Erro comum (formato indisponível) não desperdiça tempo retentando cookies.
    const formatCalls: string[][] = [];
    const formatRunner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      formatCalls.push([...args]);
      throw new Error('ERROR: Requested format is not available');
    });

    await expect(
      runYtDlpWithCookiePriority(
        'yt-dlp',
        ['https://youtube.com/watch?v=fmt123'],
        ['--cookies', 'cookies.txt'],
        {},
        formatRunner,
      ),
    ).rejects.toThrow('Requested format is not available');
    expect(formatCalls).toHaveLength(1);
    expect(formatCalls[0]).toContain('--no-cookies');
  });

  it('resolve faixa Spotify via InnerTube antes de acionar ytsearch5 no yt-dlp', async () => {
    const track: CompactTrack = {
      id: 'sp_hypnotic_fast',
      source: 'spotify',
      title: 'HYPNOTIC',
      artist: 'ATLXS',
      durationMs: 100_000,
      locator: 'ATLXS - HYPNOTIC',
    };

    const searchMock = vi.fn(async () => [
      {
        id: 'ytm_OG0REmJEG2Y',
        source: 'ytmusic' as const,
        title: 'HYPNOTIC',
        artist: 'ATLXS',
        durationMs: 100_000,
        locator: 'https://music.youtube.com/watch?v=OG0REmJEG2Y',
      },
    ]);

    const targets: string[] = [];
    const runner = vi.fn(async (_cmd: string, args: readonly string[]) => {
      targets.push(args[args.length - 1] ?? '');
      return Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]);
    });

    const result = await defaultYtDlpRamLoader(
      track,
      25 * 1024 * 1024,
      new AbortController().signal,
      runner,
      { searchImpl: searchMock },
    );

    expect(result.mode).toBe('ram');
    expect(targets).toEqual(['https://music.youtube.com/watch?v=OG0REmJEG2Y']);
  });

  it('runProcessProgressive entrega PassThrough ao atingir startThresholdBytes e conclui buffer total', async () => {
    const script = [
      'const hdr = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);',
      'const part1 = Buffer.concat([hdr, Buffer.alloc(1020, 0x11)]);',
      'process.stdout.write(part1);',
      'setTimeout(() => { process.stdout.write(Buffer.alloc(1024, 0x22)); }, 25);',
    ].join('');

    const res = await runProcessProgressive(process.execPath, ['-e', script], {
      startThresholdBytes: 512,
      highWaterMarkBytes: 4096,
      shouldStream: (buf) => buf[0] === 0x1a && buf[1] === 0x45,
    });

    expect(res.kind).toBe('stream');
    if (res.kind !== 'stream') return;

    const streamedChunks: Buffer[] = [];
    for await (const chunk of res.stream) {
      streamedChunks.push(Buffer.from(chunk));
    }
    const streamedTotal = Buffer.concat(streamedChunks);
    const completed = await res.completedBuffer;

    expect(streamedTotal.length).toBe(2048);
    expect(completed?.length).toBe(2048);
    expect(completed?.equals(streamedTotal)).toBe(true);
  });

  it('usa fast-path ios_producer em partida a frio e cai para cliente padrão se falhar', async () => {
    const track: CompactTrack = {
      id: 'ytm_fast123',
      source: 'ytmusic',
      title: 'Faixa Rápida',
      artist: 'Artista',
      durationMs: 120_000,
      locator: 'https://music.youtube.com/watch?v=fast123',
    };

    const calls: string[][] = [];
    const progressiveMock = vi.fn(async (_cmd: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args.includes('youtube:player_client=ios_producer')) {
        throw new Error('ios_producer indisponível');
      }
      return {
        kind: 'buffer' as const,
        buffer: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]),
      };
    });

    const res = await defaultYtDlpRamLoader(
      track,
      25 * 1024 * 1024,
      new AbortController().signal,
      runProcessToBuffer,
      { progressive: true, progressiveRunner: progressiveMock },
    );

    expect(res.mode).toBe('ram');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('youtube:player_client=ios_producer');
    expect(calls[0]).toContain('--ignore-config');
    expect(calls[1]).toContain('--js-runtimes');
    expect(calls[1]).toContain('--no-cookies');
  });
});
