# Task Breakdown: Discord Personal Music Bot

## Task 1: Configuração Base do Projeto, Tipagem e Validação de Ambiente

**Description:** Inicializa a estrutura do projeto Node.js 24 + TypeScript (ESM), configura scripts de build, execução, lint (`@biomejs/biome`) e testes (`vitest`), define o modelo `.env.example` e implementa o validador de variáveis de ambiente e caminhos dos binários (`ffmpeg` e `yt-dlp`).

**Acceptance criteria:**
- [x] `package.json`, `tsconfig.json` e `biome.json` configurados com suporte a TypeScript estrito (`strict: true`, sem `any`) e módulos ESM.
- [x] `src/config/env.ts` valida variáveis obrigatórias (`DISCORD_TOKEN`, `DISCORD_CLIENT_ID`), variáveis opcionais com padrão (`COMMAND_PREFIX=!`, `MAX_QUEUE_SIZE=25000`), credenciais híbridas opcionais (`SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`) e resolve automaticamente os caminhos de `ffmpeg` e `yt-dlp`.
- [x] `.gitignore` e `.env.example` criados impedindo versionamento de segredos e do diretório `tmp/audio-cache/`.

**Verification:**
- [x] Tests pass: `npm test -- --run`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Verificar detecção automática dos binários `ffmpeg` e `yt-dlp` instalados na máquina.

**Dependencies:** None

**Files likely touched:**
- `package.json`
- `tsconfig.json`
- `biome.json`
- `.env.example`
- `src/config/env.ts`

**Estimated scope:** Medium: 3-5 files

---

## Task 2: Executor Seguro de Subprocessos e Fila Circular de 25.000 Músicas

**Description:** Implementa o modelo compacto de faixa (`CompactTrack`), a fila indexada `TrackQueue` com capacidade para 25.000 músicas, `dequeue` em $O(1)$ e embaralhamento Fisher-Yates em $O(n)$, além do gerenciador de subprocessos (`process-runner.ts`) com suporte a `AbortSignal` e limpeza garantida de processos filhos.

**Acceptance criteria:**
- [x] `TrackQueue` suporta até 25.000 itens, realiza `dequeue()` em tempo constante $O(1)$ via ponteiro lógico com compactação periódica, suporta modos de repetição (`off`, `track`, `queue`) e executa `shuffle()` de 25.000 itens em `< 10 ms`.
- [x] `process-runner.ts` executa binários externos usando `spawn(bin, args, { shell: false })`, suporta leitura linha a linha (NDJSON) de `stdout` e encerra imediatamente o processo ao disparar `AbortSignal`.
- [x] Testes unitários validam limite de 25.000 faixas, integridade do *shuffle*, paginação e performance.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/ring-queue.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Confirmar tempo de execução do teste de 25.000 faixas em `< 25 ms`.

**Dependencies:** Task 1

**Files likely touched:**
- `src/utils/logger.ts`
- `src/utils/process-runner.ts`
- `src/queue/track.ts`
- `src/queue/ring-queue.ts`
- `tests/unit/ring-queue.test.ts`

**Estimated scope:** Medium: 3-5 files

---

## Checkpoint: After Tasks 1-2
- [x] All tests pass (`npm test -- --run`)
- [x] Application builds without errors (`npm run build`)
- [x] Fila de 25.000 músicas validada em memória e performance

---

## Task 3: Classificador de URLs e Resolver YouTube / YouTube Music em Stream NDJSON

**Description:** Implementa a identificação precisa de links/buscas (YouTube, YouTube Music, Spotify Track/Album/Playlist e texto livre) e o resolver do YouTube / YouTube Music via `yt-dlp`, utilizando `--flat-playlist --dump-json` em stream para liberar a primeira música imediatamente enquanto playlists de até 25.000 itens são lidas em segundo plano.

**Acceptance criteria:**
- [x] `url-classifier.ts` distingue corretamente URLs de vídeo/playlist do YouTube, faixas/playlists do YouTube Music (`music.youtube.com`), URLs do Spotify (incluindo rotas `/intl-pt/`) e queries de texto livre.
- [x] `youtube-resolver.ts` resolve a primeira faixa prioritariamente e emite lotes assíncronos (`AsyncGenerator<CompactTrack[]>`) para o restante da playlist até o limite de 25.000 músicas.
- [x] Testes cobrem todos os formatos de URL e o parser de stream NDJSON com cancelamento no meio da leitura.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/url-classifier.test.ts tests/integration/youtube-stream.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Validar que URLs com parâmetros extras (`&list=`, `?si=`) são classificadas corretamente.

**Dependencies:** Task 2

**Files likely touched:**
- `src/resolvers/url-classifier.ts`
- `src/resolvers/youtube-resolver.ts`
- `tests/unit/url-classifier.test.ts`
- `tests/integration/youtube-stream.test.ts`

**Estimated scope:** Medium: 3-5 files

---

## Task 4: Resolver Híbrido do Spotify (API Client Credentials + Fallback sem Chaves)

**Description:** Implementa a extração de metadados de faixas, álbuns e playlists do Spotify em modo híbrido (usando a API Web oficial do Spotify com paginação de 100 itens quando `SPOTIFY_CLIENT_ID` e `SPOTIFY_CLIENT_SECRET` estão configurados, e fallback automático via *embed/anonymous token* quando ausentes), gerando itens `CompactTrack` para resolução *lazy* no YouTube Music / YouTube.

**Acceptance criteria:**
- [x] Quando as credenciais do Spotify estão configuradas, pagina playlists de até 25.000 faixas via API oficial com renovação automática de token.
- [x] Quando as credenciais não estão configuradas, extrai metadados automaticamente via endpoint público/embed do Spotify sem interromper o funcionamento.
- [x] Gera o `locator` otimizado (`"Artista - Título"` com preferência por YouTube Music) sem consultar o YouTube antecipadamente para as faixas que ainda estão na fila.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/spotify-matcher.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Verificar montagem do `CompactTrack` e fallback quando as chaves do Spotify estão vazias.

**Dependencies:** Task 2, Task 3

**Files likely touched:**
- `src/resolvers/spotify-resolver.ts`
- `tests/unit/spotify-matcher.test.ts`

**Estimated scope:** Small: 1-2 files

---

## Checkpoint: After Tasks 3-4
- [x] All tests pass (`npm test -- --run`)
- [x] Application builds without errors (`npm run build`)
- [x] Resolvers do YouTube, YouTube Music e Spotify (híbrido) validados

---

## Task 5: Motor de Áudio Anti-Jitter (Pré-Buffering em RAM N/N+1 e Demux WebM/Opus Direto)

**Description:** Implementa o cache de pré-buffering 100% em memória RAM (`prebuffer-cache.ts`) que baixa a faixa atual ($N$) e pré-carrega a próxima ($N+1$) diretamente em `Buffer` via `stdout` do `yt-dlp` (priorizando formato `251` WebM/Opus 48kHz, zero escrita em disco), o pipeline de áudio (`stream-pipeline.ts`) que lê do `Buffer` na RAM usando `StreamType.WebmOpus` sem abrir o `ffmpeg` (acionando `ffmpeg` apenas como fallback para formatos não-WebM/Opus), e o gerenciador de conexão de voz (`voice-manager.ts`).

**Acceptance criteria:**
- [x] `PrebufferCache` carrega os bytes do áudio diretamente em memória RAM (`Buffer`), resolve queries *lazy* do Spotify just-in-time no YouTube Music/YouTube e mantém no máximo os buffers das faixas $N$ e $N+1$ por servidor, liberando a memória imediatamente após a transição de faixa.
- [x] `stream-pipeline.ts` detecta o cabeçalho WebM/EBML (`0x1A 0x45 0xDF 0xA3`) no `Buffer` e entrega `StreamType.WebmOpus` diretamente da RAM sem criar subprocesso `ffmpeg`, usando `ffmpeg` apenas como fallback caso o container não seja WebM/Opus.
- [x] `voice-manager.ts` gerencia o ciclo de vida da `VoiceConnection` com reconexão automática em quedas transitórias de UDP/WebSocket.

**Verification:**
- [x] Tests pass: `npx vitest run tests/integration/prebuffer-cache.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Confirmar limpeza automática dos buffers em RAM após transição de faixa.

**Dependencies:** Task 2, Task 3, Task 4

**Files likely touched:**
- `src/audio/prebuffer-cache.ts`
- `src/audio/stream-pipeline.ts`
- `src/audio/voice-manager.ts`
- `tests/integration/prebuffer-cache.test.ts`

**Estimated scope:** Medium: 3-5 files

---

## Task 6: Orquestrador de Sessão por Servidor (`GuildSession`)

**Description:** Implementa a classe `GuildSession` que coordena a `TrackQueue`, a ingestão em background de playlists grandes, o disparo automático do pré-carregamento da faixa $N+1$ assim que a faixa $N$ inicia a reprodução, e as transições do `AudioPlayer` sem desconectar do canal quando a fila termina.

**Acceptance criteria:**
- [x] Ao iniciar a reprodução da faixa $N$, dispara em background o pré-carregamento da faixa $N+1$ no `PrebufferCache`.
- [x] Ao executar `skip()`, `stop()` ou `clear()`, cancela imediatamente qualquer download/ingestão pendente da faixa interrompida via `AbortController`.
- [x] Quando a fila chega ao fim (`AudioPlayerStatus.Idle`), o bot permanece conectado no canal de voz aguardando novas músicas.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/guild-session.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Verificar que o término da fila não destrói a `VoiceConnection`.

**Dependencies:** Task 2, Task 5

**Files likely touched:**
- `src/queue/guild-session.ts`
- `tests/unit/guild-session.test.ts`

**Estimated scope:** Small: 1-2 files

---

## Checkpoint: After Tasks 5-6
- [x] All tests pass (`npm test -- --run`)
- [x] Application builds without errors (`npm run build`)
- [x] Pipeline de pré-buffering em RAM e orquestrador de sessão verificados

---

## Task 7: Abstração Híbrida de Comandos (Slash + Prefixo) e Handlers de Música

**Description:** Cria o adaptador `CommandContext` para unificar respostas a interações Slash (`/play`) e mensagens com prefixo (`!play`), e implementa todos os comandos de controle (`play`, `skip`, `stop`, `pause`, `resume`, `queue`, `shuffle`, `loop`, `np`, `clear`).

**Acceptance criteria:**
- [x] `CommandContext` abstrai `deferReply`, `reply`, extração de argumentos e validação do canal de voz do usuário tanto para `ChatInputCommandInteraction` quanto para `Message`.
- [x] Todos os comandos (`play`, `skip`, `stop`, `pause`, `resume`, `queue` paginado, `shuffle`, `loop`, `np`, `clear`) funcionam identicamente por `/comando` e por `!comando`.
- [x] O comando `queue` exibe a página solicitada, o total de músicas na fila (até 25.000) e indica caso uma playlist grande ainda esteja sendo carregada em segundo plano.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/command-parser.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Verificar parsing de argumentos com espaços e URLs em comandos por prefixo (`!play <url ou busca>`).

**Dependencies:** Task 6

**Files likely touched:**
- `src/bot/command-context.ts`
- `src/bot/commands/index.ts`
- `src/bot/commands/playback-commands.ts`
- `src/bot/commands/queue-commands.ts`
- `tests/unit/command-parser.test.ts`

**Estimated scope:** Medium: 3-5 files

---

## Task 8: Cliente Discord, Auto-Leave em Canal Vazio e Ponto de Entrada

**Description:** Configura o cliente `discord.js` com os Intents necessários (`Guilds`, `GuildVoiceStates`, `GuildMessages`, `MessageContent`), implementa o roteador de eventos para Slash e Prefixo, o script `deploy-commands.ts`, o listener de `voiceStateUpdate` que desconecta automaticamente **somente** quando o canal de voz fica vazio (sem humanos), e o ponto de entrada `src/index.ts` com limpeza no encerramento.

**Acceptance criteria:**
- [x] `voice-state-update.ts` monitora o canal de voz do bot e encerra a sessão/conexão automática **somente** quando `channel.members.filter(m => !m.user.bot).size === 0` (ou se o próprio bot for desconectado manualmente).
- [x] `deploy-commands.ts` registra as definições dos Slash Commands na API do Discord.
- [x] `src/index.ts` inicializa o bot e captura `SIGINT`/`SIGTERM` para encerrar subprocessos ativos, desconectar chamadas de voz e liberar a RAM.

**Verification:**
- [x] Tests pass: `npm test -- --run`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Validar inicialização completa e verificação de tipos sem avisos.

**Dependencies:** Task 7

**Files likely touched:**
- `src/bot/client.ts`
- `src/bot/deploy-commands.ts`
- `src/bot/events/voice-state-update.ts`
- `src/bot/events/command-router.ts`
- `src/index.ts`

**Estimated scope:** Medium: 3-5 files

---

## Checkpoint: After Tasks 7-8
- [x] All tests pass (`npm test -- --run`)
- [x] Typecheck and build pass (`npm run build`)
- [x] Core user flow works end-to-end (Slash + Prefix, 25k queue, Pre-buffering N/N+1 in RAM, Auto-leave only on empty voice channel)
- [x] Review with human

---

## Task 9: Resolvedor de Autoplay via YouTube Radio Mix (`RD<videoId>`) e Deduplicação de Histórico

**Description:** Implementa `src/resolvers/autoplay-resolver.ts` para extrair músicas relacionadas pelo estilo/gênero da faixa-semente usando a playlist algorítmica de Rádio do YouTube (`https://www.youtube.com/watch?v=<videoId>&list=RD<videoId>`) via `yt-dlp --flat-playlist --dump-json --playlist-end 15`. Suporta sementes do YouTube, YouTube Music e Spotify (resolvendo o `videoId` correspondente via busca quando a semente é do Spotify) e aplica deduplicação por ID e chave normalizada (`artista + título`) contra o histórico da sessão.

**Acceptance criteria:**
- [x] Extrai o `videoId` diretamente para faixas `youtube`/`ytmusic` e resolve o `videoId` via busca para faixas `spotify`.
- [x] Executa o `yt-dlp` com `--flat-playlist --dump-json --playlist-end 15` na URL `RD<videoId>` com suporte a `AbortSignal`.
- [x] Filtra a própria faixa-semente e qualquer faixa cujo `id`, `videoId` ou chave normalizada (`artista + título`) já conste no histórico da sessão (`playedHistory`), retornando até `limit` (padrão 5) faixas inéditas marcadas com `requestedBy: 'Autoplay'`.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/autoplay-resolver.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Verificar que faixas repetidas ou variações do mesmo título/artista são filtradas.

**Dependencies:** Task 3, Task 4

**Files likely touched:**
- `src/resolvers/autoplay-resolver.ts`
- `tests/unit/autoplay-resolver.test.ts`

**Estimated scope:** Small: 1-2 files

---

## Task 10: Integração do Ciclo de Autoplay na `GuildSession` e Comando `/autoplay` (`!autoplay [enable/disable]`)

**Description:** Integra o estado `autoplay` e o histórico circular (`playedHistory`, até 500 itens) na `GuildSession`, disparando o preenchimento automático de recomendações tanto quando uma música avulsa começa a tocar (ou quando o autoplay é ativado com fila vazia) quanto quando a última música de uma playlist entra em reprodução ou termina, mantendo o pré-buffer em RAM da faixa $N+1$. Adiciona o comando `/autoplay [modo: enable|disable]` e `!autoplay [enable|disable]` (e exibe o status em `/queue` e `/np`).

**Acceptance criteria:**
- [x] `GuildSession` expõe `autoplay` (`boolean`), `setAutoplay(enabled: boolean)` (com persistência por `guildId` entre sessões/desconexões e reinicializações) e registra faixas tocadas/enfileiradas no histórico da sessão para evitar repetição.
- [x] Quando `autoplay === true`, `loopMode === 'off'`, `queue.size === 0` e `!isIngestingPlaylist`, a sessão busca recomendações baseadas na faixa atual (música sozinha ou última música da playlist), enfileira o lote retornado e aciona `triggerNextTrackPrefetch()` para pré-carregar a $N+1$ na RAM.
- [x] Enquanto uma playlist tiver faixas restantes na fila (`queue.size > 0`) ou estiver sendo ingerida (`isIngestingPlaylist === true`), o Autoplay aguarda até a última música da playlist.
- [x] O comando `/autoplay [modo: enable|disable]` e `!autoplay [enable|disable]` (com suporte a `on`, `off`, `ativar`, `desativar` e toggle sem argumento) ativa/desativa o recurso e informa o estado no chat.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/guild-session.test.ts tests/unit/command-parser.test.ts`
- [x] Build succeeds: `npm run build`
- [x] Manual check: Testar `!autoplay enable` com uma música avulsa e com o fim de uma playlist curta.

**Dependencies:** Task 6, Task 7, Task 9

**Files likely touched:**
- `src/queue/guild-session.ts`
- `src/bot/commands/index.ts`
- `src/bot/commands/queue-commands.ts`
- `tests/unit/guild-session.test.ts`
- `tests/unit/command-parser.test.ts`

**Estimated scope:** Medium: 3-5 files

---

## Checkpoint: After Tasks 9-10 (Autoplay Complete)
- [x] All tests pass (`npm test -- --run`)
- [x] Application builds and lints without errors (`npm run build && npm run lint`)
- [x] Slash commands updated (`npm run deploy:commands`)
- [x] Review with human

---

## Task 11: Categorias de Blacklist, Persistência por Servidor e Substituição pela Versão Normal no Autoplay

**Description:** Define o enum fechado das 4 categorias de blacklist do Autoplay (`slowed`, `slowed_intensificado`, `speed_up`, `speed_up_intensificado`), persiste a lista de categorias ativas por servidor em `src/config/guild-settings.ts` e atualiza `fetchAutoplayRecommendations` (`src/resolvers/autoplay-resolver.ts`) para detectar títulos que caiam em uma categoria ativa da blacklist, extrair o nome limpo da música/artista e buscar automaticamente a **versão normal** via `resolveSingleYoutubeTrack` para adicioná-la à fila no lugar da variante bloqueada.

**Acceptance criteria:**
- [x] Classifica com precisão títulos nas 4 categorias: `slowed` (sem intensificadores), `slowed_intensificado` (`ultra`/`super`/`extreme`/`mega` + `slowed`), `speed_up` (`speed up`/`sped up`/`nightcore` sem intensificadores) e `speed_up_intensificado` (`ultra`/`super`/`extreme`/`mega` + `speed up`/`sped up`/`nightcore`).
- [x] Persiste as categorias ativas por `guildId` em `data/guild-settings.json` (iniciando vazia `[]` por padrão).
- [x] Quando `fetchAutoplayRecommendations` encontra um candidato bloqueado pela blacklist ativa, limpa os modificadores de variante do título, busca a versão normal correspondente e enfileira a versão normal (respeitando deduplicação `seenIds`/`seenKeys`).

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/autoplay-resolver.test.ts`
- [x] Build succeeds: `npm run build`

**Dependencies:** Task 9, Task 10

**Files likely touched:**
- `src/queue/track.ts`
- `src/config/guild-settings.ts`
- `src/resolvers/autoplay-resolver.ts`
- `tests/unit/autoplay-resolver.test.ts`

**Estimated scope:** Medium: 3-4 files

---

## Task 12: Integração na `GuildSession` e Comando `/blacklist` (`!blacklist`)

**Description:** Expõe o gerenciamento da blacklist na `GuildSession` (repassando as categorias ativas apenas para `fetchAutoplayRecommendations`) e adiciona o comando `/blacklist` (`!blacklist` / `!bl`) restrito às 4 categorias pré-definidas (rejeitando termos livres arbitrários).

**Acceptance criteria:**
- [x] `/blacklist` e `!blacklist` aceitam apenas as 4 categorias (`slowed`, `slowed_intensificado`, `speed_up`, `speed_up_intensificado`, além de ações `add`, `remove`, `toggle`, `list`, `clear`) e rejeitam entradas arbitrárias informando as opções válidas.
- [x] Músicas adicionadas manualmente pelo usuário via `/play` (`!play`) não sofrem interferência da blacklist.
- [x] A configuração de blacklist persiste entre desconexões e reinicializações do bot por servidor.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/guild-session.test.ts tests/unit/command-parser.test.ts`
- [x] Build succeeds: `npm run build`

**Dependencies:** Task 11

**Files likely touched:**
- `src/queue/guild-session.ts`
- `src/bot/commands/index.ts`
- `src/bot/commands/queue-commands.ts`
- `tests/unit/guild-session.test.ts`
- `tests/unit/command-parser.test.ts`

**Estimated scope:** Medium: 4-5 files

---

## Task 13: Deduplicação Canônica e Diversificação de Artistas no `autoplay-resolver.ts`

**Description:** Corrige a repetição de músicas entre uploads de canais distintos (gravadora/letra/clipe vs `- Topic`) em `buildTrackDedupeKey` e elimina o viés de repetição do mesmo artista no Autoplay ampliando a janela do Mix (`--no-cookies --playlist-end 40`), extraindo o artista principal real (`extractPrimaryArtistKey`) e filtrando artistas recém-reproduzidos (`excludeArtists`) com fallback seguro caso o Mix não contenha outros artistas.

**Acceptance criteria:**
- [x] `buildTrackDedupeKey` gera chaves idênticas para `"30PRAUM — Matuê - Imagina esse Cenário ft. Veigh"`, `"Xeulitzy — Matuê - Gorilla Roxo (Lyrics/Letra)"` e `"Matuê - Topic — Imagina esse Cenário"` / `"Matuê - Topic — Gorilla Roxo"`.
- [x] `defaultMixLineStream` utiliza `--no-cookies` e `--playlist-end 40`.
- [x] `fetchAutoplayRecommendations` evita o artista da `seedTrack` e artistas presentes em `excludeArtists` (e limita a 1 faixa por artista quando `limit > 1`), recorrendo a candidatos do mesmo artista somente como fallback se não houver artistas distintos suficientes no Mix.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/autoplay-resolver.test.ts`
- [x] Build succeeds: `npm run build`

**Dependencies:** Task 9, Task 11

**Files likely touched:**
- `src/resolvers/autoplay-resolver.ts`
- `tests/unit/autoplay-resolver.test.ts`

**Estimated scope:** Small: 2 files

---

## Task 14: Gatilho de Autoplay Faltando 20 Segundos e Fila Livre na `GuildSession`

**Description:** Substitui o preenchimento imediato de 5 faixas no início da reprodução por um agendamento que dispara **faltando 20 segundos para o término da faixa atual** (`AUTOPLAY_LEAD_TIME_MS = 20_000`) inserindo **1 faixa por vez** (`limit: 1`) e mantendo a janela dos últimos 3 artistas tocados (`recentArtists`) para rotação contínua de artistas. Garante que músicas adicionadas manualmente pelo usuário antes dos 20s finais encontrem a fila livre e toquem em seguida sem necessidade de `/skipto`.

**Acceptance criteria:**
- [x] Ao iniciar uma faixa com `durationMs > 20_000` e fila vazia, `GuildSession` não enfileira faixas do Autoplay imediatamente; dispara `maybeFillAutoplay` apenas quando faltarem `20s` para o término (ou imediatamente se `durationMs <= 20_000` / `durationMs === 0`).
- [x] Adicionar uma música via `enqueueAndPlay` / `ingestTrackStream` antes dos 20s finais cancela o timer pendente do Autoplay e posiciona a faixa do usuário como próxima da fila (e mesmo nos 20s finais, faixas manuais entram antes de recomendações pendentes do Autoplay).
- [x] `pause()` suspende o timer do Autoplay acumulando o tempo já reproduzido e `resume()` reagenda para os `20s` finais restantes; `skip()` antes dos `20s` finais com fila vazia busca 1 recomendação sob demanda sem encerrar a reprodução.
- [x] `GuildSession` repassa `excludeArtists` (últimos 3 artistas reproduzidos) e `limit: 1` ao `autoplayFetcher`.

**Verification:**
- [x] Tests pass: `npx vitest run tests/unit/guild-session.test.ts`
- [x] Full suite & build pass: `npm run build && npm test -- --run`

**Dependencies:** Task 10, Task 13

**Files likely touched:**
- `src/queue/guild-session.ts`
- `tests/unit/guild-session.test.ts`

**Estimated scope:** Small: 2 files
