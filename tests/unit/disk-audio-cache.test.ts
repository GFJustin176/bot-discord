import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskAudioCache, buildDiskCacheKey } from '../../src/audio/disk-audio-cache.js';
import type { CompactTrack } from '../../src/queue/track.js';

function makeWebmBuffer(sizeBytes: number, fillByte: number): Buffer {
  const buf = Buffer.alloc(sizeBytes, fillByte);
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  return buf;
}

function makeTrack(
  id: string,
  source: 'youtube' | 'ytmusic' | 'spotify' = 'youtube',
): CompactTrack {
  return {
    id,
    source,
    title: `Track ${id}`,
    artist: 'Artista',
    durationMs: 180_000,
    locator: source === 'spotify' ? `Artista - Track ${id}` : `https://youtube.com/watch?v=${id}`,
  };
}

const tempDirs: string[] = [];

async function createTempCacheDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bot-discord-slru-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('DiskAudioCache (SLRU Persistente em Disco)', () => {
  it('compartilha chave entre YouTube e YouTube Music e persiste índice entre reinicializações', async () => {
    const dir = await createTempCacheDir();
    const ytTrack = makeTrack('yt_abc123', 'youtube');
    const ytmTrack = makeTrack('ytm_abc123', 'ytmusic');
    expect(buildDiskCacheKey(ytTrack)).toBe('yt_abc123');
    expect(buildDiskCacheKey(ytmTrack)).toBe('yt_abc123');

    const payload = makeWebmBuffer(1024, 0x42);
    const cacheA = new DiskAudioCache({ cacheDir: dir, maxBytes: 10_000 });
    expect(await cacheA.recordQualified(ytTrack, payload)).toBe(true);
    expect(cacheA.getEntrySegment(ytTrack)).toBe('probation');

    // Segunda qualificação promove Probation -> Protected.
    expect(await cacheA.recordQualified(ytmTrack)).toBe(true);
    expect(cacheA.getEntrySegment(ytTrack)).toBe('protected');

    // Nova instância carrega o índice atômico persistido no disco.
    const cacheB = new DiskAudioCache({ cacheDir: dir, maxBytes: 10_000 });
    const loaded = await cacheB.get(ytmTrack);
    expect(loaded).toBeDefined();
    expect(loaded?.equals(payload)).toBe(true);
    expect(cacheB.getStats().protectedCount).toBe(1);
    expect(cacheB.getStats().usedBytes).toBe(1024);
  });

  it('aplica orçamento SLRU (80% Protected / 20% Probation) e evicta arquivos antigos do disco', async () => {
    const dir = await createTempCacheDir();
    // Orçamento total 1000 bytes -> Protected até 800 bytes, Probation restante.
    const cache = new DiskAudioCache({ cacheDir: dir, maxBytes: 1000 });

    const t1 = makeTrack('yt_t1');
    const t2 = makeTrack('yt_t2');
    const t3 = makeTrack('yt_t3');
    const t4 = makeTrack('yt_t4');

    // t1 e t2 (400B cada = 800B) promovidos a Protected (exatamente 80%).
    await cache.recordQualified(t1, makeWebmBuffer(400, 1));
    await cache.recordQualified(t1);
    await cache.recordQualified(t2, makeWebmBuffer(400, 2));
    await cache.recordQualified(t2);
    expect(cache.getEntrySegment(t1)).toBe('protected');
    expect(cache.getEntrySegment(t2)).toBe('protected');

    // t3 (200B) entra em Probation -> total 1000B.
    await cache.recordQualified(t3, makeWebmBuffer(200, 3));
    expect(cache.getEntrySegment(t3)).toBe('probation');
    expect(cache.getStats().usedBytes).toBe(1000);

    // t4 (200B) entra em Probation -> excede 1000B -> evicta t3 (LRU de Probation), protegendo t1 e t2.
    await cache.recordQualified(t4, makeWebmBuffer(200, 4));
    expect(cache.getEntrySegment(t3)).toBeUndefined();
    expect(existsSync(join(dir, 'yt_t3.webm'))).toBe(false);
    expect(cache.getEntrySegment(t1)).toBe('protected');
    expect(cache.getEntrySegment(t2)).toBe('protected');
    expect(cache.getEntrySegment(t4)).toBe('probation');
    expect(cache.getStats().usedBytes).toBe(1000);
  });

  it('opera como no-op quando maxBytes = 0, aceita M4A (ftyp) e rejeita bytes inválidos', async () => {
    const dir = await createTempCacheDir();
    const disabled = new DiskAudioCache({ cacheDir: dir, maxBytes: 0 });
    expect(disabled.enabled).toBe(false);
    expect(await disabled.recordQualified(makeTrack('yt_off'), makeWebmBuffer(512, 7))).toBe(false);
    expect(await disabled.get(makeTrack('yt_off'))).toBeUndefined();

    const enabled = new DiskAudioCache({ cacheDir: dir, maxBytes: 4096 });
    const invalidBuf = Buffer.from('texto-nao-audio-invalido');
    expect(await enabled.recordQualified(makeTrack('yt_invalid'), invalidBuf)).toBe(false);
    expect(enabled.getStats().trackCount).toBe(0);

    const m4aBuf = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x00, 0x00,
    ]);
    expect(await enabled.recordQualified(makeTrack('yt_m4a'), m4aBuf)).toBe(true);
    expect(existsSync(join(dir, 'yt_m4a.m4a'))).toBe(true);
    expect(enabled.getStats().trackCount).toBe(1);
  });
});
