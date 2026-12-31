import { describe, expect, it, vi } from 'vitest';
import {
  fetchYoutubeMusicRadio,
  parseDurationTextToMs,
  parseInnerTubeNextResponse,
  parseInnerTubeSearchResponse,
  parseMetricCount,
  searchYoutubeMusic,
  selectBestInnerTubeCandidate,
} from '../../src/resolvers/ytmusic-innertube.js';

describe('ytmusic-innertube (Parser WEB_REMIX e Cliente HTTP)', () => {
  it('converte métricas abreviadas de views/likes e durações MM:SS / HH:MM:SS', () => {
    expect(parseMetricCount('395M views')).toBe(395_000_000);
    expect(parseMetricCount('869K likes')).toBe(869_000);
    expect(parseMetricCount('1.2B views')).toBe(1_200_000_000);
    expect(parseMetricCount('1,234 likes')).toBe(1_234);
    expect(parseMetricCount('56')).toBe(56);
    expect(parseMetricCount('sem numero')).toBeUndefined();

    expect(parseDurationTextToMs('2:59')).toBe(179_000);
    expect(parseDurationTextToMs('1:02:15')).toBe(3_735_000);
    expect(parseDurationTextToMs('invalid')).toBe(0);
  });

  it('extrai faixas, artistas, albumId, views/likes e prioriza chips de subgênero RDATG', () => {
    const mockPayload = {
      contents: {
        singleColumnMusicWatchNextResultsRenderer: {
          tabbedRenderer: {
            watchNextTabbedResultsRenderer: {
              tabs: [
                {
                  tabRenderer: {
                    content: {
                      musicQueueRenderer: {
                        subHeaderChipCloud: {
                          chipCloudRenderer: {
                            chips: [
                              {
                                chipCloudChipRenderer: {
                                  text: { runs: [{ text: 'All' }] },
                                  navigationEndpoint: {
                                    queueUpdateCommand: {
                                      fetchContentsCommand: {
                                        watchEndpoint: { playlistId: 'RDAMVMseed1', params: 'p0' },
                                      },
                                    },
                                  },
                                },
                              },
                              {
                                chipCloudChipRenderer: {
                                  text: { runs: [{ text: 'Discover' }] },
                                  navigationEndpoint: {
                                    queueUpdateCommand: {
                                      fetchContentsCommand: {
                                        watchEndpoint: { playlistId: 'RDATiXseed1', params: 'p1' },
                                      },
                                    },
                                  },
                                },
                              },
                              {
                                chipCloudChipRenderer: {
                                  text: { runs: [{ text: 'Funk carioca' }] },
                                  navigationEndpoint: {
                                    queueUpdateCommand: {
                                      fetchContentsCommand: {
                                        watchEndpoint: { playlistId: 'RDATgmseed1', params: 'p2' },
                                      },
                                    },
                                  },
                                },
                              },
                              {
                                chipCloudChipRenderer: {
                                  text: { runs: [{ text: 'Brazilian hip-hop' }] },
                                  navigationEndpoint: {
                                    queueUpdateCommand: {
                                      fetchContentsCommand: {
                                        watchEndpoint: {
                                          playlistId: 'RDATG0b62zmEseed1',
                                          params: 'p3',
                                        },
                                      },
                                    },
                                  },
                                },
                              },
                            ],
                          },
                        },
                        content: {
                          playlistPanelRenderer: {
                            contents: [
                              {
                                playlistPanelVideoRenderer: {
                                  videoId: 'vid_hit',
                                  title: { runs: [{ text: 'F* F* M*' }] },
                                  shortBylineText: {
                                    runs: [
                                      { text: 'Filipe Ret' },
                                      { text: ' & ' },
                                      { text: 'Dallass' },
                                    ],
                                  },
                                  longBylineText: {
                                    runs: [
                                      {
                                        text: 'Filipe Ret',
                                        navigationEndpoint: {
                                          browseEndpoint: {
                                            browseId: 'UC1',
                                            browseEndpointContextSupportedConfigs: {
                                              browseEndpointContextMusicConfig: {
                                                pageType: 'MUSIC_PAGE_TYPE_ARTIST',
                                              },
                                            },
                                          },
                                        },
                                      },
                                      { text: ' • ' },
                                      {
                                        text: 'Imaterial',
                                        navigationEndpoint: {
                                          browseEndpoint: {
                                            browseId: 'MPREb_album1',
                                            browseEndpointContextSupportedConfigs: {
                                              browseEndpointContextMusicConfig: {
                                                pageType: 'MUSIC_PAGE_TYPE_ALBUM',
                                              },
                                            },
                                          },
                                        },
                                      },
                                      { text: ' • ' },
                                      { text: '240M views' },
                                      { text: ' • ' },
                                      { text: '1.3M likes' },
                                    ],
                                  },
                                  lengthText: { runs: [{ text: '3:23' }] },
                                },
                              },
                            ],
                          },
                        },
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    };

    const parsed = parseInnerTubeNextResponse(mockPayload, 'ytmusic');
    expect(parsed.genreChips.map((c) => c.label)).toEqual(['Brazilian hip-hop', 'Funk carioca']);
    expect(parsed.genreChips[0]?.playlistId).toBe('RDATG0b62zmEseed1');

    expect(parsed.items).toHaveLength(1);
    const first = parsed.items[0];
    expect(first?.track.id).toBe('ytm_vid_hit');
    expect(first?.track.artist).toBe('Filipe Ret & Dallass');
    expect(first?.track.albumId).toBe('MPREb_album1');
    expect(first?.track.durationMs).toBe(203_000);
    expect(first?.artists).toEqual(['Filipe Ret']);
    expect(first?.views).toBe(240_000_000);
    expect(first?.likes).toBe(1_300_000);
  });

  it('envia requisição WEB_REMIX com playlistId RDAMVM e lança erro em HTTP não-OK', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }));
    await fetchYoutubeMusicRadio('abc123', { fetchImpl: fetchMock as unknown as typeof fetch });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('music.youtube.com/youtubei/v1/next');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.playlistId).toBe('RDAMVMabc123');
    expect(body.params).toBe('wAEB');

    const errorFetch = vi.fn(async () => new Response('err', { status: 503 }));
    await expect(
      fetchYoutubeMusicRadio('abc123', { fetchImpl: errorFetch as unknown as typeof fetch }),
    ).rejects.toThrow('HTTP 503');
  });

  it('extrai candidatos de /youtubei/v1/search e aplica regras de variante e duração ±25s', async () => {
    const searchPayload = {
      contents: {
        tabbedSearchResultsRenderer: {
          tabs: [
            {
              tabRenderer: {
                content: {
                  sectionListRenderer: {
                    contents: [
                      {
                        musicShelfRenderer: {
                          contents: [
                            {
                              musicResponsiveListItemRenderer: {
                                playlistItemData: { videoId: 'JQ34aqP_9u8' },
                                flexColumns: [
                                  {
                                    musicResponsiveListItemFlexColumnRenderer: {
                                      text: { runs: [{ text: 'HYPNOTIC (Super Slowed)' }] },
                                    },
                                  },
                                  {
                                    musicResponsiveListItemFlexColumnRenderer: {
                                      text: {
                                        runs: [
                                          { text: 'ATLXS' },
                                          { text: ' • ' },
                                          { text: 'HYPNOTIC' },
                                          { text: ' • ' },
                                          { text: '1:58' },
                                        ],
                                      },
                                    },
                                  },
                                ],
                              },
                            },
                            {
                              musicResponsiveListItemRenderer: {
                                playlistItemData: { videoId: 'OG0REmJEG2Y' },
                                flexColumns: [
                                  {
                                    musicResponsiveListItemFlexColumnRenderer: {
                                      text: { runs: [{ text: 'HYPNOTIC' }] },
                                    },
                                  },
                                  {
                                    musicResponsiveListItemFlexColumnRenderer: {
                                      text: {
                                        runs: [
                                          { text: 'ATLXS' },
                                          { text: ' • ' },
                                          { text: 'HYPNOTIC' },
                                          { text: ' • ' },
                                          { text: '1:40' },
                                        ],
                                      },
                                    },
                                  },
                                ],
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    };

    const tracks = parseInnerTubeSearchResponse(searchPayload, 'ytmusic', 'u1');
    expect(tracks).toHaveLength(2);
    expect(tracks[1]?.id).toBe('ytm_OG0REmJEG2Y');
    expect(tracks[1]?.durationMs).toBe(100_000);
    expect(tracks[1]?.artist).toBe('ATLXS');

    const normal = selectBestInnerTubeCandidate(tracks, 'HYPNOTIC', 99_000, 25);
    expect(normal?.id).toBe('ytm_OG0REmJEG2Y');

    const superSlowed = selectBestInnerTubeCandidate(
      tracks,
      'HYPNOTIC (Super Slowed)',
      118_000,
      25,
    );
    expect(superSlowed?.id).toBe('ytm_JQ34aqP_9u8');

    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify(searchPayload), { status: 200 }),
    );
    const fetched = await searchYoutubeMusic('ATLXS HYPNOTIC', {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(fetched).toHaveLength(2);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('music.youtube.com/youtubei/v1/search');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.query).toBe('ATLXS HYPNOTIC');
    expect(typeof body.params).toBe('string');
  });
});
