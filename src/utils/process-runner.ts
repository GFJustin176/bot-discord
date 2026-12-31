import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

// Opções para execução segura de processos externos (yt-dlp / ffmpeg).
export interface ProcessRunOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly acceptedExitCodes?: readonly number[];
}

const YT_AUTH_REQUIRED_RE =
  /sign in to confirm|confirm your age|age[- ]restricted|login required|use --cookies|cookies-from-browser|members-only|private video|music premium/i;

// Verifica se o erro retornado pelo yt-dlp indica exigência de autenticação ou restrição de idade.
export function isYoutubeAuthError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return YT_AUTH_REQUIRED_RE.test(message);
}

/**
 * Executa o yt-dlp priorizando --no-cookies para evitar falhas silenciosas de cookies expirados,
 * recorrendo a cookieArgs apenas quando o YouTube exigir autenticação ou verificação de idade.
 */
export async function runYtDlpWithCookiePriority(
  ytdlpPath: string,
  baseArgs: readonly string[],
  cookieArgs: readonly string[],
  options: ProcessRunOptions = {},
  processRunner: typeof runProcessToBuffer = runProcessToBuffer,
): Promise<Buffer> {
  try {
    return await processRunner(ytdlpPath, ['--no-cookies', ...baseArgs], options);
  } catch (err) {
    if (options.signal?.aborted || cookieArgs.length === 0 || !isYoutubeAuthError(err)) {
      throw err;
    }
    return processRunner(ytdlpPath, [...cookieArgs, ...baseArgs], options);
  }
}

/**
 * Executa um binário externo sem interpolação de shell (shell: false) e coleta stdout em memória RAM (Buffer).
 * Usado para carregar os bytes da faixa diretamente na RAM no pré-buffer ou ler metadados curtos.
 */
export async function runProcessToBuffer(
  command: string,
  args: readonly string[],
  options: ProcessRunOptions = {},
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Execução cancelada antes de iniciar o subprocesso.'));
      return;
    }

    const child = spawn(command, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const killChild = (): void => {
      if (!child.killed) {
        child.kill('SIGKILL');
      }
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      killChild();
      cleanup();
      reject(new Error('Subprocesso interrompido via AbortSignal.'));
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            killChild();
            cleanup();
            reject(new Error(`Subprocesso excedeu o tempo limite de ${options.timeoutMs}ms.`));
          }, options.timeoutMs)
        : undefined;

    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (options.maxBytes && totalBytes > options.maxBytes) {
        if (!settled) {
          settled = true;
          killChild();
          cleanup();
          reject(
            new Error(
              `Saída do subprocesso excedeu o limite máximo de ${options.maxBytes} bytes em RAM.`,
            ),
          );
        }
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrChunks.length < 16) {
        stderrChunks.push(chunk);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      const acceptedExitCodes = options.acceptedExitCodes ?? [0];
      if (code !== null && acceptedExitCodes.includes(code)) {
        resolve(Buffer.concat(stdoutChunks, totalBytes));
      } else {
        const stderrText = Buffer.concat(stderrChunks).toString('utf-8').trim();
        reject(
          new Error(
            `Subprocesso finalizou com código ${code}${stderrText ? `: ${stderrText}` : ''}`,
          ),
        );
      }
    });
  });
}

/**
 * Executa um binário externo e emite cada linha de stdout de forma assíncrona (NDJSON streaming).
 * Ideal para ingerir playlists de até 25.000 músicas sem bloquear o Event Loop nem acumular texto gigante.
 */
export async function* streamProcessLines(
  command: string,
  args: readonly string[],
  options: ProcessRunOptions = {},
): AsyncGenerator<string, void, undefined> {
  if (options.signal?.aborted) {
    return;
  }

  const child = spawn(command, [...args], {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

  const killChild = (): void => {
    if (!child.killed) {
      child.kill('SIGKILL');
    }
  };

  const onAbort = (): void => {
    killChild();
  };

  options.signal?.addEventListener('abort', onAbort, { once: true });

  const rl = createInterface({
    input: child.stdout,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  try {
    for await (const line of rl) {
      if (options.signal?.aborted) {
        killChild();
        break;
      }
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        yield trimmed;
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    rl.close();
    killChild();
  }
}

export interface ProgressiveProcessOptions extends ProcessRunOptions {
  readonly startThresholdBytes?: number;
  readonly highWaterMarkBytes?: number;
  readonly shouldStream?: (initialBuffer: Buffer) => boolean;
}

export type ProgressiveProcessResult =
  | {
      readonly kind: 'stream';
      readonly initialBuffer: Buffer;
      readonly stream: PassThrough;
      readonly completedBuffer: Promise<Buffer | undefined>;
    }
  | {
      readonly kind: 'buffer';
      readonly buffer: Buffer;
    };

/**
 * Executa um binário externo e inicia a entrega progressiva via PassThrough assim que
 * startThresholdBytes estiverem em RAM e shouldStream confirmar container compatível,
 * mantendo o acúmulo paralelo em RAM até o encerramento do processo.
 */
export function runProcessProgressive(
  command: string,
  args: readonly string[],
  options: ProgressiveProcessOptions = {},
): Promise<ProgressiveProcessResult> {
  return new Promise<ProgressiveProcessResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Execução cancelada antes de iniciar o subprocesso.'));
      return;
    }

    const startThresholdBytes = options.startThresholdBytes ?? 64 * 1024;
    const highWaterMark = options.highWaterMarkBytes ?? 128 * 1024;
    const acceptedExitCodes = options.acceptedExitCodes ?? [0];

    const child = spawn(command, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const allChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let initialSettled = false;
    let streamMode = false;
    let passThrough: PassThrough | undefined;
    let resolveCompleted: ((buf: Buffer | undefined) => void) | undefined;
    let completedSettled = false;

    const finishCompleted = (buf: Buffer | undefined): void => {
      if (completedSettled) return;
      completedSettled = true;
      resolveCompleted?.(buf);
    };

    const killChild = (): void => {
      if (!child.killed) {
        child.kill('SIGKILL');
      }
    };

    const cleanupInitial = (): void => {
      if (timer) clearTimeout(timer);
    };

    const cleanupAll = (): void => {
      cleanupInitial();
      options.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      killChild();
      cleanupAll();
      if (!initialSettled) {
        initialSettled = true;
        reject(new Error('Subprocesso interrompido via AbortSignal.'));
        return;
      }
      if (passThrough && !passThrough.destroyed) {
        passThrough.destroy();
      }
      finishCompleted(undefined);
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            if (!initialSettled) {
              initialSettled = true;
              killChild();
              cleanupAll();
              reject(new Error(`Subprocesso excedeu o tempo limite de ${options.timeoutMs}ms.`));
            }
          }, options.timeoutMs)
        : undefined;

    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (options.maxBytes && totalBytes > options.maxBytes) {
        killChild();
        cleanupAll();
        if (!initialSettled) {
          initialSettled = true;
          reject(
            new Error(
              `Saída do subprocesso excedeu o limite máximo de ${options.maxBytes} bytes em RAM.`,
            ),
          );
        } else {
          passThrough?.destroy();
          finishCompleted(undefined);
        }
        return;
      }

      allChunks.push(chunk);

      if (streamMode && passThrough) {
        if (!passThrough.destroyed && !passThrough.writableEnded) {
          passThrough.write(chunk);
        }
        return;
      }

      if (!initialSettled && totalBytes >= startThresholdBytes) {
        const initialBuffer = Buffer.concat(allChunks, totalBytes);
        if (options.shouldStream && !options.shouldStream(initialBuffer)) {
          return;
        }

        initialSettled = true;
        streamMode = true;
        cleanupInitial();

        passThrough = new PassThrough({ highWaterMark });
        const completedBuffer = new Promise<Buffer | undefined>((res) => {
          resolveCompleted = res;
        });

        passThrough.on('close', () => {
          if (!completedSettled && options.signal?.aborted) {
            killChild();
            finishCompleted(undefined);
          }
        });

        passThrough.write(initialBuffer);

        resolve({
          kind: 'stream',
          initialBuffer,
          stream: passThrough,
          completedBuffer,
        });
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrChunks.length < 16) {
        stderrChunks.push(chunk);
      }
    });

    child.on('error', (err) => {
      cleanupAll();
      if (!initialSettled) {
        initialSettled = true;
        reject(err);
        return;
      }
      if (passThrough && !passThrough.destroyed) {
        passThrough.destroy(err);
      }
      finishCompleted(undefined);
    });

    child.on('close', (code) => {
      cleanupAll();
      const succeeded = code !== null && acceptedExitCodes.includes(code);

      if (!initialSettled) {
        initialSettled = true;
        if (succeeded) {
          resolve({
            kind: 'buffer',
            buffer: Buffer.concat(allChunks, totalBytes),
          });
        } else {
          const stderrText = Buffer.concat(stderrChunks).toString('utf-8').trim();
          reject(
            new Error(
              `Subprocesso finalizou com código ${code}${stderrText ? `: ${stderrText}` : ''}`,
            ),
          );
        }
        return;
      }

      if (passThrough && !passThrough.destroyed && !passThrough.writableEnded) {
        passThrough.end();
      }
      if (succeeded && totalBytes > 0) {
        finishCompleted(Buffer.concat(allChunks, totalBytes));
      } else {
        finishCompleted(undefined);
      }
    });
  });
}
