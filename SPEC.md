# Spec: Discord Personal Music Bot (High-Capacity & Low-Jitter Audio Engine)

## Objective

Construir um bot de música pessoal para Discord, dimensionado para operação local (ou futura VPS gratuita) em servidores pequenos (1 a 3 usuários), capaz de reproduzir faixas avulsas, álbuns e playlists do **YouTube**, **YouTube Music** e **Spotify** com suporte a filas de até **25.000 músicas**.

O sistema prioriza duas propriedades críticas de engenharia:
1. **Estabilidade absoluta de reprodução de áudio (Zero Speed-Jitter / Zero Cutouts / Zero Disk I/O):** Eliminação de variações de velocidade (efeito *rubber-banding* do buffer WebRTC do Discord causado por oscilação de rede HTTP) e de cortes de áudio por meio de **pré-buffering em memória RAM (faixas $N$ e $N+1$)**, **demux direto de pacotes WebM/Opus em memória sem abrir o `ffmpeg` no formato `251`** e **isolamento do loop de envio de pacotes RTP/UDP**.
2. **Escalabilidade de fila com resolução tardia (*Lazy Resolution* + *Streaming Ingestion*):** Capacidade de enfileirar até 25.000 faixas consumindo menos de 15 MB de memória adicional para a fila, iniciando a reprodução da primeira faixa em segundos enquanto o restante da playlist é ingerido em segundo plano, e resolvendo o stream real de áudio apenas para a faixa atual ($N$) e a próxima faixa ($N+1$).

## Tech Stack

- **Runtime:** Node.js `v24.19.0` (LTS) com TypeScript `^5.8.0` (ESM, `strict: true`)
- **Discord Gateway & Voice:**
  - `discord.js` `^14.18.0` — Interação com Gateway e Slash Commands
  - `@discordjs/voice` `^0.18.0` — Conexão de voz UDP/RTP e controle de estado do player
  - `@snazzah/davey` `^0.1.0` — Implementação do protocolo DAVE (E2EE de voz do Discord)
  - `prism-media` `^1.3.5` + `@discordjs/opus` `^0.10.0` (ou `mediaplex`) — Demux de WebM/Ogg Opus e fallback de codificação nativa
- **Extração de Mídia e Metadados:**
  - `yt-dlp` (`2026.08.18+`, binário nativo no sistema) — Extração de streams do YouTube / YouTube Music e ingestão em streaming (`--flat-playlist --dump-json`)
  - `ffmpeg` (binário nativo no sistema) — Remux/transcodificação assíncrona com buffer local
  - API Web do Spotify (`Client Credentials Flow` via `undici` nativo + fallback de *embed/anonymous token*) — Paginação rápida de playlists e álbuns do Spotify (lotes de 100 faixas) sem necessidade de conta Spotify Premium
- **Qualidade, Testes e Ferramental:**
  - Test Runner: `vitest` `^3.0.0`
  - Linter / Formatter: `@biomejs/biome` `^1.9.0`
  - Execução em Desenvolvimento: `tsx` `^4.19.0`

## Commands

```bash
# Instalação de dependências
npm install

# Desenvolvimento (com recarregamento automático)
npm run dev

# Compilação TypeScript (verificação de tipos + build para dist/)
npm run build

# Execução em produção (após build)
npm run start

# Registro dos Slash Commands no servidor Discord de desenvolvimento
npm run deploy:commands

# Execução da suíte de testes unitários e de integração
npm test -- --run

# Execução de testes com relatório de cobertura
npm run test:coverage

# Verificação e correção de formatação/lint
npm run lint
npm run lint:fix
```

## Project Structure

```text
bot-discord/
├── src/
│   ├── index.ts                  → Ponto de entrada, inicialização do cliente Discord e encerramento gracioso
│   ├── config/
│   │   └── env.ts                → Validação estrita de variáveis de ambiente, prefixo e caminhos de binários (ffmpeg, yt-dlp)
│   ├── bot/
│   │   ├── client.ts             → Configuração do Client (Intents: Guilds, GuildVoiceStates, GuildMessages, MessageContent)
│   │   ├── command-context.ts    → Abstração unificada para responder tanto a Slash Commands quanto a mensagens com prefixo
│   │   ├── deploy-commands.ts    → Script de registro de Slash Commands na API do Discord
│   │   ├── commands/             → Handlers compartilhados (/play e !play, skip, stop, queue, shuffle, loop, np, clear, autoplay)
│   │   └── events/               → Listeners (interactionCreate, messageCreate, voiceStateUpdate, clientReady)
│   ├── queue/
│   │   ├── track.ts              → Definição enxuta de CompactTrack (metadados leves de baixo consumo de RAM)
│   │   ├── ring-queue.ts         → Fila indexada O(1) para dequeue, Fisher-Yates shuffle O(n) e limite de 25.000 itens
│   │   └── guild-session.ts      → Orquestrador por servidor (conecta fila, autoplay, pre-fetcher, resolver e player de voz)
│   ├── resolvers/
│   │   ├── url-classifier.ts     → Identificação de URLs/queries (YouTube, YT Music, Spotify Track/Album/Playlist, busca textual)
│   │   ├── youtube-resolver.ts   → Ingestão via yt-dlp (--flat-playlist em stream NDJSON) e resolução de URL de áudio (formato 251 WebM/Opus)
│   │   ├── spotify-resolver.ts   → Paginação da API do Spotify em background e conversão lazy (Artista + Título + ISRC → YT Music/YouTube)
│   │   └── autoplay-resolver.ts  → Geração de fila dinâmica de recomendações via YouTube Radio Mix (RD<videoId>) com deduplicação
│   ├── audio/
│   │   ├── prebuffer-cache.ts    → Pré-buffering 100% em memória RAM para as faixas N e N+1 (zero escrita em SSD/disco)
│   │   ├── stream-pipeline.ts    → Demux WebM/Opus direto da RAM (sem abrir ffmpeg no formato 251; ffmpeg apenas como fallback)
│   │   └── voice-manager.ts      → Gerenciamento de VoiceConnection, reconexão automática e prevenção de deriva de clock
│   └── utils/
│       ├── logger.ts             → Logger estruturado de baixo overhead
│       └── process-runner.ts     → Gerenciamento seguro de subprocessos (yt-dlp / ffmpeg) com AbortSignal e limpeza de órfãos
├── tests/
│   ├── unit/
│   │   ├── ring-queue.test.ts    → Testes de capacidade (25.000 itens), complexidade O(1) e shuffle
│   │   ├── url-classifier.test.ts→ Testes de detecção de links Spotify, YouTube e YouTube Music
│   │   └── spotify-matcher.test.ts → Testes de montagem de query de correspondência (ISRC / duração / título)
│   └── integration/
│       ├── prebuffer-cache.test.ts → Testes do ciclo de vida do buffer em disco e limpeza automática
│       └── youtube-stream.test.ts  → Testes de leitura de NDJSON em stream para grandes playlists
├── tmp/
│   └── audio-cache/              → Diretório temporário para pré-buffering das faixas N e N+1 (ignorado no Git)
├── SPEC.md                       → Especificação técnica do projeto (este documento)
├── .env.example                  → Modelo de variáveis de ambiente
├── biome.json                    → Configuração de lint e formatação
├── tsconfig.json                 → Configuração do compilador TypeScript
└── package.json                  → Manifesto de pacotes e scripts
```

## Code Style

- **Idioma de Comentários e Mensagens:** Comentários técnicos e mensagens voltadas ao usuário exclusivamente em Português do Brasil (pt-BR), adotando tom impessoal, objetivo e direto.
- **Convenções de Nomenclatura:**
  - Arquivos: `kebab-case.ts`
  - Classes, Interfaces e Tipos: `PascalCase`
  - Funções, Métodos e Variáveis: `camelCase`
  - Constantes Globais: `UPPER_SNAKE_CASE`
- **Tipagem e Tratamento de Erros:** Proibido o uso de `any`. Operações externas (`yt-dlp`, `ffmpeg`, chamadas HTTP ao Spotify) devem sempre aceitar `AbortSignal` para cancelamento imediato ao pular de faixa (`/skip`) ou limpar a fila (`/stop`).

```typescript
// Representação compacta de uma faixa na fila para suportar 25.000 itens com < 5 MB de RAM.
export interface CompactTrack {
  readonly id: string;
  readonly source: 'youtube' | 'ytmusic' | 'spotify';
  readonly title: string;
  readonly artist: string;
  readonly durationMs: number;
  // Para YouTube/YTM contém o videoId; para Spotify contém a query otimizada para resolução tardia.
  readonly locator: string;
  // Preenchido apenas no instante da reprodução ou pré-carregamento (faixa N e N+1).
  resolvedFilePath?: string;
}

/**
 * Fila circular baseada em ponteiro lógico para garantir remoção O(1)
 * sem realocação de memória em listas de até 25.000 faixas.
 */
export class TrackQueue {
  private readonly maxCapacity: number;
  private items: CompactTrack[] = [];
  private head = 0;

  constructor(maxCapacity = 25_000) {
    this.maxCapacity = maxCapacity;
  }

  public get size(): number {
    return this.items.length - this.head;
  }

  public enqueueBatch(tracks: readonly CompactTrack[]): number {
    const available = this.maxCapacity - this.size;
    if (available <= 0) return 0;

    const slice = tracks.length > available ? tracks.slice(0, available) : tracks;
    this.items.push(...slice);
    return slice.length;
  }

  public dequeue(): CompactTrack | undefined {
    if (this.size === 0) return undefined;
    const track = this.items[this.head];
    this.head += 1;

    // Compacta o array subjacente apenas quando o espaço ocioso ultrapassa 2.048 posições.
    if (this.head >= 2048 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return track;
  }
}
```

## Feature Spec: Autoplay (Rádio Dinâmica estilo Rythm.fm)

### 1. Interface de Comando (`/autoplay` e `!autoplay`)
- **Sintaxe:**
  - Slash Command: `/autoplay [modo: enable | disable]`
  - Comando por Prefixo: `!autoplay [enable | disable]` (aceitando também sinônimos `on`, `off`, `ativar`, `desativar` ou alternância *toggle* caso nenhum argumento seja passado; atalhos: `ap`, `radio`).
- **Estado Persistente por Servidor (`GuildSession`):**
  - `autoplay: boolean` inicia como `false` apenas na primeira vez em que o bot entra no servidor.
  - Uma vez alterado via `/autoplay [enable|disable]` ou `!autoplay [enable|disable]`, o estado permanece **persistente para aquele servidor (`guildId`)** entre desconexões de voz (`/stop`, canal vazio) e reinicializações do processo (salvo em arquivo JSON local de preferências por guilda), só mudando quando o comando for executado novamente.
  - Ao ativar (`enable`) enquanto uma música já está tocando como faixa única (com fila vazia e sem ingestão de playlist em andamento), a sessão agenda o preenchimento do Autoplay para os **20 segundos finais** da faixa atual (ou dispara imediatamente caso faltem `<= 20s` ou a duração seja desconhecida) para que a faixa $N+1$ entre no pré-buffer em RAM sem ocupar a fila antecipadamente.
  - Exibido também nos comandos `/queue` (`!queue`), `/np` (`!np`) e `/config` (`!status`) para visibilidade do estado atual (`Autoplay: on | off`).

### 2. Motor de Recomendação Multi-Semente estilo Rythm.fm (`ytmusic-innertube.ts` + `autoplay-resolver.ts`)
- **Fonte Primária via InnerTube `WEB_REMIX` (`music.youtube.com/youtubei/v1/next`):**
  - Consulta diretamente via `fetch` nativo (`RDAMVM<videoId>`, `params: "wAEB"`, sem cookies ou API keys, timeout `4s` e cache LRU em memória de 32 mixes) obtendo lotes de 50 faixas com artistas estruturados, `albumId`, métricas reais (`views` e `likes`) e chips dinâmicos de subgênero (`RDATG...`/`RDATg...`).
  - **Fallback Automático:** Caso o endpoint `WEB_REMIX` falhe ou não retorne candidatos, aciona automaticamente `yt-dlp --no-cookies --flat-playlist --dump-json --playlist-end 40`.
  - **Faixa-semente do Spotify (`sp_<spotifyId>`):** Resolve o `videoId` correspondente no YouTube Music (com cache LRU de 64 IDs para evitar novas resoluções da mesma semente).
- **Janela Multi-Semente (`primeSeedTrack` + até 12 `seedTracks`) e Regra de 15% (`GuildSession`):**
  - A primeira faixa tocada com o player ocioso define a `primeSeedTrack` (âncora imutável ★, preservada durante toda a sessão).
  - Faixas subsequentes só entram em `seedTracks` após serem efetivamente ouvidas por **$\ge 15\%$** da duração (descontando pausas); faixas puladas antes de 15% entram apenas no histórico de exclusão e não contaminam o gênero da rádio. Ao atingir o limite de 12 sementes, remove-se a semente mais antiga distinta de `primeSeedTrack`.
- **Ranking Híbrido Multi-Semente, Deduplicação e Diversidade:**
  - Combina até 3 âncoras (`primeSeedTrack`, semente mais recente e penúltima semente qualificada ou chip de subgênero `RDATG`/`RDATg`) via pontuação híbrida: co-ocorrência multi-semente (*Jaccard*, 40%), *Reciprocal Rank Fusion* ponderado (30%), confiança de engajamento (*Wilson Score* $z = 1.96$ sobre `likes/views` + piso logarítmico, 20%) e afinidade de duração (10%).
  - **Deduplicação e Diversidade:** Aplica histórico circular de até 500 faixas com chave canônica `NFD`, rotação de artistas (`excludeArtists`, janela dos últimos 3 artistas) e supressão de faixas do mesmo `albumId` da música atual (recorrendo a mesmo álbum/artista apenas como último fallback).
  - Exibe a `Semente Principal (★)` e contagem `N/12` em `/config` (`!status`).

### 3. Gatilhos de Acionamento aos 20 Segundos Finais (Música Sozinha vs. Playlist)
1. **Agendamento Faltando 20 Segundos (`AUTOPLAY_LEAD_TIME_MS = 20_000`, 1 faixa por vez):**
   - Quando a faixa atual (música única, última faixa de uma playlist ou faixa do próprio Autoplay) está tocando com `queue.size === 0` e `!isIngestingPlaylist`, o `GuildSession` **não** enfileira recomendações no início da música: agenda um timer para **`duração - tempoDecorrido - 20s`** (disparando imediatamente apenas se restarem `<= 20s` ou `durationMs <= 0`).
   - Ao atingir a janela de `20s` finais, o Autoplay busca **1 recomendação** (`limit: 1`), insere na fila e aciona `triggerNextTrackPrefetch()` para pré-carregar a próxima música ($N+1$) em RAM a tempo da transição sem cortes.
   - Dessa forma, se o usuário adicionar uma música via `/play` enquanto ouve a faixa atual (antes dos 20s finais), a fila ainda está vazia, o timer do Autoplay é cancelado e a música do usuário entra diretamente na **1ª posição da fila** sem necessidade de `/skipto`. Mesmo caso o usuário use `/play` já nos 20s finais (quando a recomendação pendente do Autoplay já estiver na fila), faixas manuais são inseridas **antes** das recomendações pendentes do Autoplay.
   - `pause()` pausa a contagem e cancela o timer ativo; `resume()` recalcula o tempo restante e reagenda o timer. Se o usuário executar `/skip` antes dos 20s finais com a fila vazia, `advanceToNextTrack` aciona o preenchimento sob demanda imediatamente.
2. **Quando o usuário toca uma playlist e ela chega ao fim:**
   - Enquanto houver músicas da playlist na fila (`queue.size > 0`) ou ingestão de playlist em andamento (`isIngestingPlaylist === true`), o Autoplay não interfere na fila.
   - Assim que a **última música da playlist** entra em reprodução (deixando `queue.size === 0` e `!isIngestingPlaylist`), o timer de `20s` antes do término é agendado usando essa **última música da playlist** como semente (`seedTrack`), renovando o ciclo faixa a faixa enquanto a fila permanecer vazia.
3. **Interação com Loop e Stop/Clear:**
   - Se `loopMode !== 'off'` (`track` ou `queue`), o loop tem precedência sobre o Autoplay.
   - `/stop` (`!stop`) encerra a reprodução e desconecta; `/clear` (`!clear`) limpa a fila atual e cancela buscas de Autoplay em voo.

### 4. Blacklist Categorizada de Variantes do Autoplay (`/blacklist` e `!blacklist`)
- **Escopo Exclusivo:** Aplica-se **somente** às músicas recomendadas e adicionadas automaticamente pelo **Autoplay**. Músicas ou playlists adicionadas manualmente pelo usuário via `/play` (`!play`) nunca são bloqueadas ou substituídas pela blacklist.
- **Categorias Fechadas (Enum Estrito — Sem Termos Livres):**
  O comando aceita exclusivamente as 4 categorias pré-definidas abaixo (rejeitando qualquer termo arbitrário digitado pelo usuário):
  1. `slowed`: faixas com `slowed` no título sem intensificador (`ultra`, `super`, `extreme`, `mega`).
  2. `slowed_intensificado`: faixas com `ultra slowed`, `super slowed`, `extreme slowed` ou `mega slowed` no título.
  3. `speed_up`: faixas com `speed up`, `sped up` ou `nightcore` no título sem intensificador (`ultra`, `super`, `extreme`, `mega`).
  4. `speed_up_intensificado`: faixas com `ultra`, `super`, `extreme` ou `mega` combinados com `speed up`, `sped up` ou `nightcore` no título.
- **Interface de Comando (`/blacklist`, `!blacklist`, `!bl`):**
  - Slash Command: `/blacklist [acao: toggle | add | remove | list | clear] [categoria: slowed | slowed_intensificado | speed_up | speed_up_intensificado]`
  - Prefixo: `!blacklist` (lista categorias ativas), `!blacklist [add|remove] <categoria>` (ou alternância direta `!blacklist <categoria>`), `!blacklist clear`.
  - Persistência por servidor (`guildId`) no mesmo armazenamento `data/guild-settings.json` do Autoplay (iniciando vazia `[]` por padrão quando o bot entra no servidor).
- **Substituição Automática pela Versão Normal (`autoplay-resolver.ts`):**
  - Quando o mix do Autoplay retornar uma faixa cujo título se enquadre em uma categoria ativa da blacklist do servidor:
    1. O resolvedor remove os sufixos/modificadores da variante (`Slowed`, `Ultra Slowed`, `Super Slowed`, `Reverb`, `Sped Up`, `Speed Up`, `Nightcore`, etc.) do título para extrair o nome base da música e o artista.
    2. Realiza a busca pela **versão normal (original)** da mesma música via `resolveSingleYoutubeTrack("<artista> - <título limpo>", targetSource, 'Autoplay')` (que filtra variantes `slowed`/`sped up`).
    3. Caso a versão normal seja encontrada e ainda não conste no histórico/fila (`seenIds`/`seenKeys`), ela é adicionada à fila no lugar da versão bloqueada.

## Feature Spec: Baixa Latência de Partida (`/play` / `/skipto`) e Cache Persistente SLRU

Para reduzir o tempo até o primeiro áudio na 1ª faixa da sessão e no comando `/skipto` preservando a estabilidade anti-jitter, o pipeline de extração e reprodução opera em 4 camadas complementares:

1. **Cache Persistente `SLRU` em Disco (`src/audio/disk-audio-cache.ts`):**
   - Controlado por `AUDIO_CACHE_MAX_MB` (valores permitidos: `0 | 256 | 512 | 1024`, padrão `512` MB; `0` desativa).
   - Armazena arquivos WebM/Opus e Ogg/Opus em `data/audio-cache/` com índice JSON atômico (`data/audio-cache/index.json` gravado via arquivo temporário + `rename`, sem dependências externas).
   - Segmentação **SLRU** com `20%` em *Probation* (faixas recém-qualificadas) e `80%` em *Protected* (faixas mais ouvidas, promovidas após re-acesso/qualificação). Evicção LRU remove arquivos antigos do disco quando o teto em bytes é atingido.
   - **Anti-poluição:** uma faixa recém-baixada só é gravada/promovida no cache em disco ao atingir `>= 15%` de escuta efetiva na `GuildSession`. Em *cache hit*, o áudio é lido do disco para RAM em `< 15 ms` com demux direto sem `ffmpeg`.
   - O uso atual (`X / Y MB`, total de faixas e faixas protegidas) é exibido em `/config` (`!status`).
2. **Busca Textual e Resolução *Lazy* via InnerTube `WEB_REMIX` (`src/resolvers/ytmusic-innertube.ts`):**
   - Estende o cliente InnerTube com `POST https://music.youtube.com/youtubei/v1/search` (`WEB_REMIX`, filtro `Songs` com fallback para busca geral) para buscas textuais (`/play <texto>`) e resolução *lazy* de faixas Spotify (`sp_...`), respeitando `buildVariantMatchRules` e tolerância de duração `±25s`, mantendo fallback automático para `yt-dlp`.
3. ***Progressive RAM Tee-Stream* e Fast-Path `ios_producer` (`src/audio/prebuffer-cache.ts` + `src/audio/stream-pipeline.ts`):**
   - Em partida a frio (1ª música da sessão ou `/skipto` sem *hit* em RAM nem no disco), prioriza `--ignore-config --extractor-args youtube:player_client=ios_producer` (sem *ad-gate* de 4s do `tv_samsung`, entregando áudio em ~2,5–3,6s), com fallback automático para cliente padrão (`WebM/Opus 251` em `PassThrough` com limiar de `64 KB` e `highWaterMark: 128 KB`).
   - O pré-carregamento em background da faixa $N+1$ mantém o cliente padrão (`251` WebM/Opus nativo, zero `ffmpeg`) com download completo em RAM para transição instantânea.
4. **Prioridade Inteligente de Cookies e Isolamento de Config no `yt-dlp`:**
   - Invocações do `yt-dlp` executam com `--ignore-config --no-cookies` primeiro (impedindo interferência de `yt-dlp.conf` global), recorrendo a `cookies.txt` (`ytdlpCookieArgs`) apenas quando o YouTube retorna erro explícito de autenticação, verificação de bot ou restrição de idade.

## Testing Strategy

- **Framework:** `vitest` (execução rápida compatível com ESM e TypeScript nativo).
- **Localização:** `tests/unit/` para lógica pura e `tests/integration/` para pipelines de processo e sistema de arquivos.
- **Níveis de Teste e Expectativa de Cobertura:**
  - **Unitários (meta $\ge 90\%$ de cobertura nos módulos `queue/` e `resolvers/url-classifier`):**
    - Inserção, remoção $O(1)$, paginação e *shuffle* de 25.000 itens na `TrackQueue` validando tempo de execução ($< 10\text{ ms}$) e ausência de vazamento de referências.
    - Classificação de URLs (links curtos `youtu.be`, `music.youtube.com`, `open.spotify.com/track|playlist|album`, links internacionalizados `/intl-pt/`).
    - Resolução de Autoplay (`autoplay-resolver.ts`) e ciclo de vida na `GuildSession`: acionamento em faixa avulsa, acionamento apenas na última faixa de uma playlist, resolução de semente do Spotify e deduplicação contra histórico (`playedHistory`).
  - **Integração:**
    - Parser de stream NDJSON simulando saída do `yt-dlp --flat-playlist` com milhares de linhas e cancelamento via `AbortController`.
    - Gerenciador de `PrebufferCache` garantindo que apenas os arquivos das faixas $N$ e $N+1$ permaneçam em `tmp/audio-cache/` e que arquivos antigos sejam removidos imediatamente após a transição de faixa.

## Boundaries

- **Always do (Sempre fazer):**
  - Validar todas as entradas de comandos do Discord e sanitizar argumentos antes de passá-los via array de argumentos (`spawn(bin, args)`, nunca via shell interpolado `shell: true`) ao `yt-dlp` e `ffmpeg`.
  - Encerrar subprocessos (`yt-dlp` e `ffmpeg`) e limpar arquivos temporários em `tmp/audio-cache/` ao pular música, parar reprodução ou desconectar do canal de voz.
  - Utilizar resolução *lazy* (sob demanda) para faixas do Spotify e listas grandes do YouTube.
  - Executar testes e verificação de tipos (`npm run build && npm test -- --run`) antes de concluir qualquer etapa de implementação.
- **Ask first (Perguntar antes):**
  - Adicionar banco de dados persistente (ex.: SQLite/PostgreSQL) caso deseje salvar filas ou favoritos entre reinicializações do bot.
  - Adicionar novas dependências externas fora do escopo de áudio/Discord definido nesta especificação.
  - Alterar o limite máximo de 25.000 faixas ou a política de retenção de cache em disco.
- **Never do (Nunca fazer):**
  - Resolver ou baixar streams de áudio de todas as músicas da playlist simultaneamente (causa bloqueio imediato de IP e esgotamento de RAM/disco).
  - Utilizar `Array.prototype.shift()` diretamente em arrays de dezenas de milhares de itens no loop principal.
  - Versionar tokens (`.env`), cookies de autenticação ou arquivos de áudio temporários no Git.
  - Executar comandos de shell concatenando strings fornecidas pelo usuário (risco de Command Injection).

## Success Criteria

1. **Capacidade e Performance da Fila:** Enfileirar, paginar e embaralhar (*shuffle*) 25.000 faixas na `TrackQueue` deve consumir `< 15 MB` de RAM adicional na heap V8 e concluir operações de `dequeue` em $O(1)$ e `shuffle` de 25.000 itens em `< 10 ms`.
2. **Tempo até o Primeiro Áudio (Time-to-First-Audio em Playlists Grandes):** Ao adicionar uma playlist de 1.000 a 25.000 músicas, a primeira faixa deve ser extraída e iniciar a reprodução sem aguardar o término da leitura de toda a playlist (ingestão assíncrona progressiva em background).
3. **Estabilidade de Reprodução (Zero Oscilação de Velocidade / Cortes / Zero Escrita em Disco):**
   - A reprodução não deve realizar streaming HTTP direto para o encoder em tempo real sem amortecimento; o áudio da faixa atual ($N$) e da próxima ($N+1$) deve ser pré-carregado diretamente em `Buffer` na memória RAM (`PrebufferCache`, com teto de segurança configurável por faixa), eliminando escritas em SSD/disco.
   - Sempre que o stream de origem do YouTube/YouTube Music estiver no formato WebM/Opus 48kHz estéreo (formato `251`), o pipeline deve fazer o *demux* direto dos pacotes Opus a partir da RAM (`StreamType.WebmOpus`) **sem invocar o processo `ffmpeg`**, usando `ffmpeg` apenas como fallback para containers não-WebM/Opus.
4. **Suporte Multi-Plataforma e Comandos Duplos:** Os comandos devem funcionar tanto via **Slash Commands** (`/play`, `/skip`, `/stop`, `/queue`, `/shuffle`, `/loop`, `/np`, `/clear`, `/autoplay`) quanto por **prefixo de mensagem no chat** (ex.: `!play`, `!skip`, `!autoplay [enable/disable]`), aceitando URLs de faixas, álbuns e playlists do **Spotify** (modo híbrido: API Client Credentials + fallback embed/anônimo), **YouTube** e **YouTube Music**, além de buscas por texto livre.
5. **Política Estrita de Permanência em Voz:** O bot **não** deve desconectar quando a fila terminar se ainda houver usuários no canal de voz; a desconexão automática deve ocorrer **somente** quando o canal de voz ficar vazio (sem membros humanos), ou mediante comando explícito (`stop`).
6. **Prevenção de Vazamento de Recursos:** Após 50 trocas de faixa (`skip`) ou término da fila, não deve haver processos `ffmpeg`/`yt-dlp` órfãos em execução nem acúmulo de mais de 2 arquivos temporários por servidor em `tmp/audio-cache/`.
7. **Autoplay Contínuo e Sem Repetições:** Quando `autoplay` estiver habilitado (`enable`), tocar uma música avulsa ou chegar à última faixa de uma playlist deve enfileirar automaticamente faixas relacionadas (via YouTube Radio Mix `RD<videoId>` da última faixa tocada) sem repetir músicas já reproduzidas na sessão e mantendo o pré-carregamento em RAM da faixa $N+1$.

## Open Questions (Resolvidas)

1. **Credenciais do Spotify:** **Resolvido** — Configurado suporte híbrido (`SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` via Client Credentials para paginação oficial de grandes playlists, com fallback automático via embed/token anônimo caso as chaves não estejam definidas).
2. **Interação no Discord:** **Resolvido** — Suporte simultâneo a **Slash Commands** (`/play`) e comandos por **prefixo no chat** (`!play`, configurável via `COMMAND_PREFIX`).
3. **Comportamento de Desconexão Automática:** **Resolvido** — Desconectar automaticamente **somente** quando o canal de voz ficar vazio (sem membros humanos).

