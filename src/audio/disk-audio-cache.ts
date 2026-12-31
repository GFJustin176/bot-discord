import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getEnvConfig } from '../config/env.js';
import type { CompactTrack } from '../queue/track.js';
import { logger } from '../utils/logger.js';
import { detectContainerFormat } from './stream-pipeline.js';

export type SlruSegment = 'probation' | 'protected';

export interface DiskCacheEntry {
  readonly key: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly segment: SlruSegment;
  readonly hits: number;
  readonly lastAccessedAt: number;
  readonly title: string;
}

export interface DiskCacheStats {
  readonly enabled: boolean;
  readonly usedBytes: number;
  readonly maxBytes: number;
  readonly trackCount: number;
  readonly protectedCount: number;
  readonly probationCount: number;
  readonly hits: number;
  readonly misses: number;
}

interface DiskCacheIndexPayload {
  readonly version: 1;
  readonly entries: DiskCacheEntry[];
}

const INDEX_FILENAME = 'index.json';
const PROTECTED_RATIO = 0.8;

// Identifica extensão suportada para armazenamento em disco (WebM/Ogg Opus e M4A/MP4).
function detectCacheableAudioExtension(buffer: Buffer): 'webm' | 'ogg' | 'm4a' | undefined {
  const container = detectContainerFormat(buffer);
  if (container === 'webm' || container === 'ogg') {
    return container;
  }
  if (
    buffer.length >= 12 &&
    buffer[4] === 0x66 &&
    buffer[5] === 0x74 &&
    buffer[6] === 0x79 &&
    buffer[7] === 0x70
  ) {
    return 'm4a';
  }
  return undefined;
}

/**
 * Gera chave determinística de cache em disco para a faixa, compartilhando
 * o mesmo arquivo entre YouTube e YouTube Music quando o videoId coincide.
 */
export function buildDiskCacheKey(track: Pick<CompactTrack, 'id' | 'source' | 'locator'>): string {
  if (track.id.startsWith('yt_') || track.id.startsWith('ytm_')) {
    const rawVid = track.id.slice(track.id.indexOf('_') + 1).replace(/[^a-zA-Z0-9_-]/g, '');
    if (rawVid.length > 0) {
      return `yt_${rawVid}`;
    }
  }
  const sanitized = track.id.replace(/[^a-zA-Z0-9_-]/g, '_');
  return sanitized.length > 0 ? sanitized : 'track_unknown';
}

/**
 * Cache persistente em disco com política SLRU (20% Probation / 80% Protected).
 * Armazena apenas faixas WebM/Opus ou Ogg/Opus qualificadas (>= 15% de escuta)
 * com índice JSON atômico e evicção LRU estrita pelo limite configurado em bytes.
 */
export class DiskAudioCache {
  private readonly cacheDir: string;
  private readonly maxBytes: number;
  private readonly probation = new Map<string, DiskCacheEntry>();
  private readonly protectedMap = new Map<string, DiskCacheEntry>();
  private probationBytes = 0;
  private protectedBytes = 0;
  private hits = 0;
  private misses = 0;
  private persistChain: Promise<void> = Promise.resolve();
  private writeCounter = 0;

  constructor(options?: { readonly cacheDir?: string; readonly maxBytes?: number }) {
    const env = options?.cacheDir && options?.maxBytes !== undefined ? undefined : getEnvConfig();
    this.cacheDir =
      options?.cacheDir ?? env?.audioCacheDir ?? join(process.cwd(), 'data', 'audio-cache');
    this.maxBytes = Math.max(0, options?.maxBytes ?? env?.audioCacheMaxBytes ?? 0);

    if (this.maxBytes > 0) {
      this.loadIndexSync();
    }
  }

  public get enabled(): boolean {
    return this.maxBytes > 0;
  }

  public getStats(): DiskCacheStats {
    return {
      enabled: this.enabled,
      usedBytes: this.probationBytes + this.protectedBytes,
      maxBytes: this.maxBytes,
      trackCount: this.probation.size + this.protectedMap.size,
      protectedCount: this.protectedMap.size,
      probationCount: this.probation.size,
      hits: this.hits,
      misses: this.misses,
    };
  }

  // Lê o áudio WebM/Ogg diretamente do disco em caso de cache hit.
  public async get(track: CompactTrack): Promise<Buffer | undefined> {
    if (!this.enabled) {
      return undefined;
    }

    const key = buildDiskCacheKey(track);
    const inProtected = this.protectedMap.get(key);
    const entry = inProtected ?? this.probation.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }

    const filePath = join(this.cacheDir, entry.fileName);
    try {
      const buffer = await readFile(filePath);
      if (buffer.length === 0) {
        this.removeEntryFromMaps(key);
        await this.schedulePersistIndex();
        this.misses += 1;
        return undefined;
      }

      this.hits += 1;
      if (inProtected) {
        this.touchProtected({
          ...entry,
          hits: entry.hits + 1,
          lastAccessedAt: Date.now(),
        });
        await this.schedulePersistIndex();
      }
      return buffer;
    } catch {
      this.removeEntryFromMaps(key);
      await this.schedulePersistIndex();
      this.misses += 1;
      return undefined;
    }
  }

  /**
   * Registra uma faixa qualificada (>= 15% de escuta):
   * - Se já estava em Probation, promove para Protected (80% Top Ouvidas).
   * - Se já estava em Protected, atualiza recência (MRU).
   * - Se ainda não estava em disco e o Buffer for WebM/Ogg válido, grava atomicamente em Probation.
   */
  public async recordQualified(track: CompactTrack, buffer?: Buffer): Promise<boolean> {
    if (!this.enabled) {
      return false;
    }

    const key = buildDiskCacheKey(track);
    const now = Date.now();

    const existingProtected = this.protectedMap.get(key);
    if (existingProtected) {
      this.touchProtected({
        ...existingProtected,
        hits: existingProtected.hits + 1,
        lastAccessedAt: now,
      });
      await this.schedulePersistIndex();
      return true;
    }

    const existingProbation = this.probation.get(key);
    if (existingProbation) {
      this.probation.delete(key);
      this.probationBytes = Math.max(0, this.probationBytes - existingProbation.bytes);
      this.touchProtected({
        ...existingProbation,
        segment: 'protected',
        hits: existingProbation.hits + 1,
        lastAccessedAt: now,
      });
      const evicted = this.enforceBudgets();
      await this.deleteFiles(evicted);
      await this.schedulePersistIndex();
      return true;
    }

    if (!buffer || buffer.length === 0 || buffer.length > this.maxBytes) {
      return false;
    }

    const extension = detectCacheableAudioExtension(buffer);
    if (!extension) {
      return false;
    }

    const fileName = `${key}.${extension}`;
    const finalPath = join(this.cacheDir, fileName);
    this.writeCounter += 1;
    const tmpPath = join(this.cacheDir, `${fileName}.${process.pid}.${this.writeCounter}.tmp`);

    try {
      await mkdir(this.cacheDir, { recursive: true });
      await writeFile(tmpPath, buffer);
      await rename(tmpPath, finalPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      logger.warn('DiskAudioCache', `Falha ao gravar faixa em disco (${track.title})`, {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }

    const entry: DiskCacheEntry = {
      key,
      fileName,
      bytes: buffer.length,
      segment: 'probation',
      hits: 1,
      lastAccessedAt: now,
      title: track.title,
    };

    this.probation.set(key, entry);
    this.probationBytes += entry.bytes;

    const evicted = this.enforceBudgets();
    await this.deleteFiles(evicted);
    await this.schedulePersistIndex();
    return true;
  }

  // Retorna o segmento atual de uma chave (útil para inspeção e testes).
  public getEntrySegment(
    track: Pick<CompactTrack, 'id' | 'source' | 'locator'>,
  ): SlruSegment | undefined {
    const key = buildDiskCacheKey(track);
    if (this.protectedMap.has(key)) return 'protected';
    if (this.probation.has(key)) return 'probation';
    return undefined;
  }

  private touchProtected(entry: DiskCacheEntry): void {
    const prev = this.protectedMap.get(entry.key);
    if (prev) {
      this.protectedBytes = Math.max(0, this.protectedBytes - prev.bytes);
      this.protectedMap.delete(entry.key);
    }
    this.protectedMap.set(entry.key, entry);
    this.protectedBytes += entry.bytes;
  }

  private removeEntryFromMaps(key: string): void {
    const prot = this.protectedMap.get(key);
    if (prot) {
      this.protectedMap.delete(key);
      this.protectedBytes = Math.max(0, this.protectedBytes - prot.bytes);
      return;
    }
    const prob = this.probation.get(key);
    if (prob) {
      this.probation.delete(key);
      this.probationBytes = Math.max(0, this.probationBytes - prob.bytes);
    }
  }

  // Aplica os tetos SLRU (80% Protected / 20% Probation) retornando arquivos evictados do disco.
  private enforceBudgets(): DiskCacheEntry[] {
    const evicted: DiskCacheEntry[] = [];
    const protectedLimit = Math.floor(this.maxBytes * PROTECTED_RATIO);

    while (this.protectedBytes > protectedLimit && this.protectedMap.size > 0) {
      const oldestKey = this.protectedMap.keys().next().value;
      if (oldestKey === undefined) break;
      const demoted = this.protectedMap.get(oldestKey);
      this.protectedMap.delete(oldestKey);
      if (!demoted) continue;

      this.protectedBytes = Math.max(0, this.protectedBytes - demoted.bytes);
      const asProbation: DiskCacheEntry = { ...demoted, segment: 'probation' };
      this.probation.set(asProbation.key, asProbation);
      this.probationBytes += asProbation.bytes;
    }

    while (this.probationBytes + this.protectedBytes > this.maxBytes) {
      if (this.probation.size > 0) {
        const oldestKey = this.probation.keys().next().value;
        if (oldestKey === undefined) break;
        const removed = this.probation.get(oldestKey);
        this.probation.delete(oldestKey);
        if (removed) {
          this.probationBytes = Math.max(0, this.probationBytes - removed.bytes);
          evicted.push(removed);
        }
        continue;
      }

      if (this.protectedMap.size > 0) {
        const oldestKey = this.protectedMap.keys().next().value;
        if (oldestKey === undefined) break;
        const removed = this.protectedMap.get(oldestKey);
        this.protectedMap.delete(oldestKey);
        if (removed) {
          this.protectedBytes = Math.max(0, this.protectedBytes - removed.bytes);
          evicted.push(removed);
        }
        continue;
      }
      break;
    }

    return evicted;
  }

  private async deleteFiles(entries: readonly DiskCacheEntry[]): Promise<void> {
    for (const entry of entries) {
      await unlink(join(this.cacheDir, entry.fileName)).catch(() => undefined);
    }
  }

  private loadIndexSync(): void {
    const indexPath = join(this.cacheDir, INDEX_FILENAME);
    if (!existsSync(indexPath)) {
      return;
    }

    try {
      const raw = readFileSync(indexPath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<DiskCacheIndexPayload>;
      if (!Array.isArray(parsed.entries)) {
        return;
      }

      for (const entry of parsed.entries) {
        if (
          !entry ||
          typeof entry.key !== 'string' ||
          typeof entry.fileName !== 'string' ||
          typeof entry.bytes !== 'number' ||
          entry.bytes <= 0
        ) {
          continue;
        }
        if (!existsSync(join(this.cacheDir, entry.fileName))) {
          continue;
        }

        const normalized: DiskCacheEntry = {
          key: entry.key,
          fileName: entry.fileName,
          bytes: entry.bytes,
          segment: entry.segment === 'protected' ? 'protected' : 'probation',
          hits: typeof entry.hits === 'number' && entry.hits > 0 ? entry.hits : 1,
          lastAccessedAt: typeof entry.lastAccessedAt === 'number' ? entry.lastAccessedAt : 0,
          title: typeof entry.title === 'string' ? entry.title : entry.key,
        };

        if (normalized.segment === 'protected') {
          this.protectedMap.set(normalized.key, normalized);
          this.protectedBytes += normalized.bytes;
        } else {
          this.probation.set(normalized.key, normalized);
          this.probationBytes += normalized.bytes;
        }
      }

      // Garante conformidade caso AUDIO_CACHE_MAX_MB tenha sido reduzido entre execuções.
      const evicted = this.enforceBudgets();
      if (evicted.length > 0) {
        void this.deleteFiles(evicted).then(() => this.schedulePersistIndex());
      }
    } catch {
      this.probation.clear();
      this.protectedMap.clear();
      this.probationBytes = 0;
      this.protectedBytes = 0;
    }
  }

  private schedulePersistIndex(): Promise<void> {
    this.persistChain = this.persistChain.then(async () => {
      const payload: DiskCacheIndexPayload = {
        version: 1,
        entries: [...this.protectedMap.values(), ...this.probation.values()],
      };
      const indexPath = join(this.cacheDir, INDEX_FILENAME);
      this.writeCounter += 1;
      const tmpPath = join(
        this.cacheDir,
        `${INDEX_FILENAME}.${process.pid}.${this.writeCounter}.tmp`,
      );
      try {
        await mkdir(this.cacheDir, { recursive: true });
        await writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
        await rename(tmpPath, indexPath);
      } catch (err) {
        await unlink(tmpPath).catch(() => undefined);
        logger.warn('DiskAudioCache', 'Falha ao persistir índice do cache em disco', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    return this.persistChain;
  }
}

let defaultDiskAudioCacheInstance: DiskAudioCache | undefined;

// Obtém a instância compartilhada do cache SLRU inicializada sob demanda.
export function getDefaultDiskAudioCache(): DiskAudioCache {
  if (!defaultDiskAudioCacheInstance) {
    defaultDiskAudioCacheInstance = new DiskAudioCache();
  }
  return defaultDiskAudioCacheInstance;
}
