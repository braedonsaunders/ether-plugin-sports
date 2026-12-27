# Sports & Live Events (`community.live-events`)

A unified hosted TypeScript plugin for Ether combining:
- **Live TV Sports & PPV Event Channels** (`livetv_source`): reads owner-granted Ether IPTV sources (`permissions.livetv: "read"` with opaque `livetv-ref://` playback) plus optional M3U playlists and Xtream Codes IPTV logins, with multi-source failover, auto-selection of live/PPV event groups, and ESPN/Tickarr EPG enrichment.
- **Sports Screen, Scores, Standings & Overlays** (merged from [`braedonsaunders/ether-plugin-sports`](https://github.com/braedonsaunders/ether-plugin-sports)): 18-league live scores, schedules, standings, teams, boxing fight cards, the `Sports` and `Game` screens, and 4 surfaces (`scorebug`, `ticker`, `alert`, `tonight`).

## Features

- **Unified `sports` live feed & screens:** `GET /ether/v1/live/sports/{events,events/{id},entities,standings}` and `POST /ether/v1/screens/sports/sources/game-links`, with `leagues` (18 leagues) and `region` (`us` | `ca` | `gb` | `eu` | `au` | `all`) settings. Disable the separate `org.ether.sports` plugin if you install this combined build to avoid duplicate Sports screens.
- **Multi-source Ether IPTV, M3U & Xtream failover/combine:** pool duplicate streams across providers onto one channel, or fall back to the first working source.
- **Auto-select live & PPV groups:** automatically scans live sports, PPV, and league-pass groups when **Included groups** is empty (`autoSelectLiveGroups`, default `true`).
- **Encrypted backup Xtream slot:** primary (`xtreamPassword`) and backup (`backupXtreamPassword`) Xtream credentials are stored encrypted in Ether's secret store. Legacy pipe-delimited `backupXtreamServers` entries remain supported for backward compatibility (unencrypted).
- **Event windowing & filtering:** keeps only live/PPV events within your before/after hour window while filtering empty slots, placeholders, rebroadcasts, and optional adult groups.
- **Stable channel IDs & EPG enrichment:** channel IDs stay tied to the canonical event (not `streams[0].url`), keeping favorites, locks, and guide data stable when stream quality/priority changes.
- **Tickarr-first scheduling with ESPN fallback:** uses Tickarr's single schedule endpoint first (covering 70+ leagues and 3,900+ events), querying ESPN only for the 7 token-only leagues (`f1`, `nascar`, `indycar`, `atp`, `wta`, `pga`, `ufc`) plus full Division I `ncaam`/`ncaaw` (`groups=50`) supplementation when Tickarr succeeds. Automatically falls back to all 25 ESPN scoreboards if Tickarr is unavailable, with stale-cache fallback during transient outages.
- **Broadcast networks & stale-slot suppression:** appends broadcast network names to Live now card details (`status.detail`) and tracks undated or dateless solo-time placeholders so dead provider slots stop resurrecting across refreshes.

## Key Settings

- **Sports screen and scores:** `leagues`, `region`, `publishLiveEvents`.
- **Playlist & Xtream sources:** `m3uUrl`, `m3uPriority`, `xtreamServer`, `xtreamUsername`, `xtreamPassword` (secret), `xtreamOutput`, `xtreamPriority`.
- **Backup sources (advanced):** `sourceStrategy` (`combine` | `failover`), sealed backup Xtream slot (`backupXtreamServer`, `backupXtreamUsername`, `backupXtreamPassword`, `backupXtreamOutput`, `backupXtreamPriority`), extra `m3uUrls`, legacy `backupXtreamServers`, and `categoryMappings` (`Source => Target`, case preserved).
- **Channel groups:** `selectedGroups` (supports `*` wildcards), `autoSelectLiveGroups`, `autoIncludeNewGroups`, `hideAdultGroups`.
- **Lineup & guide:** `startChannel`, `groupMode`, `filterMode`, `eventLeadHours`, `eventAfterHours`, `tickarrMode`, `marketScope`, `eventDedupeMode`, `televisedOnly`.

## Development, Testing & Packing

```sh
# Offline unit tests (Node 24+)
npm test

# Conformance check & copy lint via Ether
ether plugin check .

# Pack verified archive
ether plugin pack -o dist/community.live-events-0.11.0.etherpkg .
```

## License & Attribution

Licensed under **GPL-3.0-only** ([LICENSE](LICENSE)). The Sports feed, screens, surfaces, standings, win probability, play-by-play, and boxing data modules under `src/sports/`, `screens/`, and `surfaces/` are merged from [`braedonsaunders/ether-plugin-sports`](https://github.com/braedonsaunders/ether-plugin-sports).

## Notes

- Dynamic IPTV/Xtream redirect CDNs can be allowlisted per source in Ether's **Live TV → Sources → Playback CDN domains** (for example, `*.your-cdn.example`) rather than in plugin code.
- `/ether/view/overview` reads only from in-memory or KV cache to stay well inside Ether's 2-second view budget; cold caches display a warming notice until the next refresh completes.
