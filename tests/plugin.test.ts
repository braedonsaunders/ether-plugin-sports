import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const kvStore = new Map<string, string>();
const secrets = new Map<string, string>();
let fetchCalls: string[] = [];
let mockFetchImpl: (req: { url: string }) => { status: number; body: string } = () => ({ status: 500, body: "" });
let mockFetchManyImpl: ((reqs: { url: string }[]) => ({ status: number; body: string } | { error: { message: string } })[]) | null = null;

(globalThis as any).ether = {
  http: {
    fetch(req: { url: string }) {
      fetchCalls.push(req.url);
      return mockFetchImpl(req);
    },
    fetchMany(reqs: { url: string }[]) {
      for (const r of reqs) fetchCalls.push(r.url);
      if (mockFetchManyImpl) return mockFetchManyImpl(reqs);
      return reqs.map(() => ({ status: 500, body: "" }));
    },
  },
  kv: {
    get(key: string) {
      return kvStore.get(key) ?? null;
    },
    put(key: string, val: string) {
      kvStore.set(key, val);
    },
    delete(key: string) {
      kvStore.delete(key);
    },
  },
  secret: {
    get(name: string) {
      const val = secrets.get(name);
      if (val === undefined) throw new Error("unavailable");
      return val;
    },
  },
  settings: {
    get() {
      return {};
    },
  },
  log() {},
};

const mod = await import("../src/plugin.ts");
const {
  handle,
  parseRawListValue,
  sanitizeUrlForError,
  sanitizeErrorText,
  findExtInfTitleComma,
  tzOffsetHoursFromLabel,
  parseTitleTimestampMs,
  compileGroupMatcher,
  isLikelyLiveEventGroup,
  scoreStreamResolution,
  formatQualityBadge,
  isValidHttpUrl,
  extractStreamHostname,
  loadEspnGames,
  loadSchedules,
  resolveSourceConfig,
  passesFilterMode,
  buildFallbackProgrammes,
  feedEventDurationMs,
  normalizeEventDedupeKey,
  classifySport,
  hasExplicitCalendarDate,
  isPlaceholderOrNonLive,
} = mod;

function resetMocks() {
  kvStore.clear();
  secrets.clear();
  fetchCalls = [];
  mockFetchImpl = () => ({ status: 500, body: "" });
  mockFetchManyImpl = null;
}

test("parseRawListValue preserves case and commas inside array entries", () => {
  assert.deepEqual(
    parseRawListValue(["https://example.com|MyUser|Pass,With,Commas", "Sports => My Sports"]),
    ["https://example.com|MyUser|Pass,With,Commas", "Sports => My Sports"],
  );
  assert.deepEqual(
    parseRawListValue("https://a.example/list.m3u?Token=AbC,123\nhttps://b.example/list.m3u"),
    ["https://a.example/list.m3u?Token=AbC,123", "https://b.example/list.m3u"],
  );
});

test("sanitizeUrlForError and sanitizeErrorText redact all credential formats", () => {
  assert.equal(
    sanitizeUrlForError("https://alice:S3cr3t@iptv.example.com:8080/get.php?username=alice&password=pw&token=abc&api_key=xyz"),
    "https://***:***@iptv.example.com:8080/get.php?username=***&password=***&token=***&api_key=***",
  );
  assert.equal(
    sanitizeUrlForError("https://iptv.example.com/movie/alice/myPass/123.mkv"),
    "https://iptv.example.com/movie/alice/***/123.mkv",
  );
  assert.equal(
    sanitizeErrorText("fail: https://iptv.example.com|MyUser|MyPass|ts"),
    "fail: https://iptv.example.com|***|***|ts",
  );
});

test("findExtInfTitleComma preserves commas inside M3U titles", () => {
  const line = '#EXTINF:-1 tvg-id="ufc" group-title="PPV, Live",UFC 310: Las Vegas, NV';
  const idx = findExtInfTitleComma(line);
  assert.equal(line.slice(idx + 1), "UFC 310: Las Vegas, NV");
});

test("tzOffsetHoursFromLabel uses accurate DST rules across years", () => {
  // 2026: US DST starts Sun Mar 8 (2nd Sunday), ends Sun Nov 1 (1st Sunday)
  assert.equal(tzOffsetHoursFromLabel("ET", 2026, 2, 7), 5);
  assert.equal(tzOffsetHoursFromLabel("ET", 2026, 2, 8), 4);
  assert.equal(tzOffsetHoursFromLabel("ET", 2026, 10, 1), 5);
  // 2026: UK DST starts Sun Mar 29 (last Sunday), ends Sun Oct 25 (last Sunday)
  assert.equal(tzOffsetHoursFromLabel("UK", 2026, 2, 28), 0);
  assert.equal(tzOffsetHoursFromLabel("UK", 2026, 2, 29), -1);
  assert.equal(tzOffsetHoursFromLabel("UK", 2026, 9, 24), -1);
  assert.equal(tzOffsetHoursFromLabel("UK", 2026, 9, 25), 0);
  // 2026: AU DST ends Sun Apr 5 (1st Sunday), starts Sun Oct 4 (1st Sunday)
  assert.equal(tzOffsetHoursFromLabel("SYDNEY", 2026, 3, 4), -11);
  assert.equal(tzOffsetHoursFromLabel("SYDNEY", 2026, 3, 5), -10);
  assert.equal(tzOffsetHoursFromLabel("SYDNEY", 2026, 9, 4), -11);
});

test("parseTitleTimestampMs respects explicit Z and applies local TZ to naive ISO", () => {
  const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const utc = parseTitleTimestampMs("Game 2026-07-01T20:00Z", nowMs, "US Sports");
  const naiveEt = parseTitleTimestampMs("Game 2026-07-01 20:00", nowMs, "US Sports");
  assert.equal(utc, Date.UTC(2026, 6, 1, 20, 0, 0));
  // July ET = EDT (UTC-4), so 20:00 EDT = 00:00 UTC next day
  assert.equal(naiveEt, Date.UTC(2026, 6, 2, 0, 0, 0));
});

test("compileGroupMatcher matches wildcards without ReDoS on repeated stars", () => {
  const matcher = compileGroupMatcher(["*****us*****ppv*****"]);
  const start = Date.now();
  assert.equal(matcher("US | Live PPV Events"), true);
  assert.equal(matcher("UK News " + "a".repeat(5000)), false);
  assert.ok(Date.now() - start < 100);
});

test("scoreStreamResolution and formatQualityBadge detect 4K/60fps/HEVC/HDR", () => {
  assert.ok(scoreStreamResolution("Lakers vs Celtics 4K 60fps HEVC HDR") > scoreStreamResolution("Lakers vs Celtics 1080p"));
  assert.equal(formatQualityBadge("Game 2160p 60fps HEVC HDR10"), "4K 60fps HEVC HDR");
});

test("resolveSourceConfig loads sealed backup Xtream secret and legacy list preserving case", () => {
  resetMocks();
  secrets.set("xtreamPassword", "PrimPass");
  secrets.set("backupXtreamPassword", "BkpPass,Case");
  const cfg = resolveSourceConfig({
    path: "/ether/health",
    settings: {
      xtreamServer: "https://primary.example.com",
      xtreamUsername: "PrimUser",
      xtreamPriority: 1,
      backupXtreamServer: "https://backup.example.com",
      backupXtreamUsername: "BkpUser",
      backupXtreamOutput: "ts",
      backupXtreamPriority: 3,
      backupXtreamServers: ["https://legacy.example.com|LegUser|LegPass|ts"],
      categoryMappings: ["US PPV => My Custom PPV"],
    },
  });
  assert.equal(cfg.xtreamSources.length, 3);
  assert.equal(cfg.xtreamSources[1].label, "Backup Xtream");
  assert.equal(cfg.xtreamSources[1].password, "BkpPass,Case");
  assert.equal(cfg.xtreamSources[2].username, "LegUser");
  assert.equal(cfg.xtreamSources[2].password, "LegPass");
  assert.equal(cfg.categoryRules[0].targetCategory, "My Custom PPV");
});

test("loadEspnGames preserves stale cache when all ESPN fetches fail", () => {
  resetMocks();
  const nowMs = Date.now();
  const staleGame = [
    {
      id: "123",
      leagueId: "nfl",
      leagueLabel: "NFL",
      sport: "nfl",
      name: "Bills vs. Chiefs",
      startMs: nowMs,
      venue: "",
      broadcasts: ["CBS"],
      home: null,
      away: null,
      tokens: [],
      logo: "",
      isLive: true,
      state: "in",
    },
  ];
  // Backdate beyond ESPN_TTL_MS (2 min) so it attempts a fresh fetch.
  kvStore.set("espn_v4", JSON.stringify({ storedAt: nowMs - 300_000, value: staleGame }));
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ error: { message: "timeout" } }));
  const got = loadEspnGames(nowMs, false);
  assert.equal(got.length, 1);
  assert.equal(got[0].id, "123");
  // Ensure stale cache was NOT overwritten with empty array.
  const stored = JSON.parse(kvStore.get("espn_v4")!);
  assert.equal(stored.value.length, 1);
});

test("publishLiveEvents defaults to true and can be disabled to suppress fetches", () => {
  resetMocks();
  const disabled = handle({
    path: "/ether/v1/live/events/events",
    settings: { m3uUrl: "https://example.com/list.m3u", selectedGroups: ["Sports"], publishLiveEvents: false },
  });
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.body, { events: [], nextPollSec: 60 });
  assert.equal(fetchCalls.length, 0);

  mockFetchImpl = (req) => {
    if (req.url.includes("tickarr")) {
      return {
        status: 200,
        body: JSON.stringify({
          events: [
            {
              id: "nba-live-1",
              sport_slug: "basketball",
              league_slug: "nba",
              league_name: "NBA",
              home_team_name: "Boston Celtics",
              away_team_name: "Los Angeles Lakers",
              start_time_utc: new Date(Date.now() - 1800_000).toISOString(),
              status: "in_progress",
              broadcast: "ESPN",
            },
          ],
        }),
      };
    }
    return { status: 404, body: "" };
  };
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

  const enabled = handle({
    path: "/ether/v1/live/events/events",
    settings: { m3uUrl: "https://example.com/list.m3u", selectedGroups: ["Sports"] },
  });
  assert.equal(enabled.status, 200);
  assert.equal((enabled.body as any).events.length, 1);
  assert.equal((enabled.body as any).nextPollSec, 60);
});

test("overview route returns warming notice immediately on cold cache with zero HTTP calls", () => {
  resetMocks();
  const res = handle({
    path: "/ether/view/overview",
    settings: { m3uUrl: "https://example.com/list.m3u", selectedGroups: ["Sports"] },
  });
  assert.equal(res.status, 200);
  assert.equal(fetchCalls.length, 0);
  const bodyStr = JSON.stringify(res.body);
  assert.ok(bodyStr.includes("$t:overview_warming"));
  assert.ok(bodyStr.includes("$t:overview_source_health"));
});

test("merge_all channel ID stays stable when a higher-resolution stream is added", () => {
  resetMocks();
  const now = new Date();
  const iso = now.toISOString().slice(0, 16) + "Z";
  const m3u1 = [
    "#EXTM3U",
    `#EXTINF:-1 group-title="Sports",Lakers vs Celtics ${iso} 720p`,
    "https://a.example.com/720p.m3u8",
  ].join("\n");
  const m3u2 = [
    "#EXTM3U",
    `#EXTINF:-1 group-title="Sports",Lakers vs Celtics ${iso} 4K 60fps`,
    "https://a.example.com/4k.m3u8",
    `#EXTINF:-1 group-title="Sports",Lakers vs Celtics ${iso} 720p`,
    "https://a.example.com/720p.m3u8",
  ].join("\n");
  mockFetchImpl = (req) => ({ status: 200, body: req.url.includes("list1") ? m3u1 : m3u2 });
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 404, body: "" }));

  const r1 = handle({
    path: "/ether/channels.json",
    settings: {
      m3uUrl: "https://example.com/list1.m3u",
      selectedGroups: ["Sports"],
      tickarrMode: "off",
      eventDedupeMode: "merge_all",
    },
  });
  const r2 = handle({
    path: "/ether/channels.json",
    settings: {
      m3uUrl: "https://example.com/list2.m3u",
      selectedGroups: ["Sports"],
      tickarrMode: "off",
      eventDedupeMode: "merge_all",
    },
  });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const c1 = (r1.body as any).channels;
  const c2 = (r2.body as any).channels;
  assert.equal(c1.length, 1);
  assert.equal(c2.length, 1);
  assert.equal(c1[0].id, c2[0].id);
  assert.equal(c2[0].streams[0].url, "https://a.example.com/4k.m3u8");
});

test("configure route validates xtreamPriority, backupXtreamPriority, backupXtreamServer, URL whitespace, and publishLiveEvents", () => {
  const res = handle({
    path: "/ether/configure",
    body: {
      settings: {
        m3uUrl: "https://bad url.example.com/a.m3u",
        xtreamPriority: 0,
        backupXtreamServer: "https://",
        backupXtreamPriority: -1,
        publishLiveEvents: "yes",
      },
    },
  });
  assert.equal(res.status, 200);
  const errors = (res.body as any).errors;
  assert.ok(errors.m3uUrl);
  assert.ok(errors.xtreamPriority);
  assert.ok(errors.backupXtreamServer);
  assert.ok(errors.backupXtreamPriority);
  assert.ok(errors.publishLiveEvents);
  assert.equal(isValidHttpUrl("https://example.com:8080/list.m3u"), true);
  assert.equal(isValidHttpUrl("https://bad host/a"), false);
});

test("non-team Tickarr events with title only are retained for matching", () => {
  resetMocks();
  const startIso = new Date(Date.now() + 3600_000).toISOString();
  const tickarrBody = JSON.stringify({
    events: [
      {
        id: "box-1",
        sport_slug: "boxing",
        league_slug: "boxing",
        league_name: "Boxing",
        title: "Canelo vs Crawford Championship",
        start_time_utc: startIso,
        status: "scheduled",
        broadcast: "DAZN",
      },
    ],
  });
  const m3u = [
    "#EXTM3U",
    '#EXTINF:-1 group-title="PPV",Boxing: Canelo vs Crawford Live',
    "https://a.example.com/canelo.m3u8",
  ].join("\n");
  mockFetchImpl = (req) => ({
    status: 200,
    body: req.url.includes("tickarr") ? tickarrBody : m3u,
  });
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 404, body: "" }));

  loadSchedules(Date.now(), true, true);
  const res = handle({
    path: "/ether/channels.json",
    settings: {
      m3uUrl: "https://example.com/boxing.m3u",
      selectedGroups: ["PPV"],
      tickarrMode: "on",
      filterMode: "espn_only",
    },
  });
  assert.equal(res.status, 200);
  const channels = (res.body as any).channels;
  assert.equal(channels.length, 1);
  assert.ok(channels[0].name.includes("Canelo"));
});

test("loadSchedules is Tickarr-first: only fetches 7 token-only plus D1 NCAA ESPN leagues when Tickarr succeeds", () => {
  resetMocks();
  const nowMs = Date.now();
  mockFetchImpl = (req) => {
    if (req.url.includes("tickarr")) {
      return {
        status: 200,
        body: JSON.stringify({
          events: [
            {
              id: "nba-1",
              sport_slug: "basketball",
              league_slug: "nba",
              league_name: "NBA",
              home_team_name: "Boston Celtics",
              away_team_name: "Los Angeles Lakers",
              start_time_utc: new Date(nowMs + 3600_000).toISOString(),
              status: "scheduled",
              broadcast: "ESPN",
            },
          ],
        }),
      };
    }
    return { status: 404, body: "" };
  };
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

  const res = loadSchedules(nowMs, true, true);
  assert.equal(res.tickarrGames.length, 1);
  const espnCalls = fetchCalls.filter((u) => u.includes("site.api.espn.com"));
  assert.equal(espnCalls.length, 9);
  assert.equal(espnCalls.some((u) => u.includes("mens-college-basketball/scoreboard?groups=50")), true);
  assert.equal(espnCalls.some((u) => u.includes("womens-college-basketball/scoreboard?groups=50")), true);
  assert.equal(espnCalls.some((u) => u.includes("/nfl/") || u.includes("/nba/") || u.includes("/nhl/")), false);
});

test("loadSchedules falls back to all 25 ESPN scoreboards when Tickarr fails", () => {
  resetMocks();
  const nowMs = Date.now();
  mockFetchImpl = () => ({ status: 500, body: "" });
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

  loadSchedules(nowMs, true, true);
  const espnCalls = fetchCalls.filter((u) => u.includes("site.api.espn.com"));
  assert.equal(espnCalls.length, 25);
});

function fnv1aHexTest(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

test("classifySport, feedEventDurationMs, and passesFilterMode align durations", () => {
  const startMs = Date.parse("2026-12-20T02:00:00Z");
  const cageFuryFeed: any = {
    rawTitle: "LIVE EVENT 10 - 9pm Cage Fury FC 163",
    cleanTitle: "LIVE EVENT 10 - 9pm Cage Fury FC 163",
    groupTitle: "Live Pay-Per View",
    sport: classifySport("LIVE EVENT 10 - 9pm Cage Fury FC 163", "Live Pay-Per View"),
    parsedStartMs: startMs,
    url: "https://a.example.com/cffc.m3u8",
  };
  assert.equal(cageFuryFeed.sport, "ufc");
  assert.equal(feedEventDurationMs(cageFuryFeed.sport, cageFuryFeed.cleanTitle), 3.0 * 3600_000);
  assert.equal(passesFilterMode(cageFuryFeed, null, "active_events", startMs + 2.9 * 3600_000, 1, 0), true);
  assert.equal(passesFilterMode(cageFuryFeed, null, "active_events", startMs + 3.1 * 3600_000, 1, 0), false);

  const prelimFeed: any = {
    rawTitle: "UFC 334 Prelims",
    cleanTitle: "UFC 334 Prelims",
    groupTitle: "PPV",
    sport: classifySport("UFC 334 Prelims", "PPV"),
    parsedStartMs: startMs,
    url: "https://a.example.com/prelims.m3u8",
  };
  assert.equal(feedEventDurationMs(prelimFeed.sport, prelimFeed.cleanTitle), 1.25 * 3600_000);
  assert.equal(passesFilterMode(prelimFeed, null, "active_events", startMs + 1.1 * 3600_000, 1, 0), true);
  assert.equal(passesFilterMode(prelimFeed, null, "active_events", startMs + 1.5 * 3600_000, 1, 0), false);
});

test("buildFallbackProgrammes omits pregame and postgame when leadHours=0 and afterHours=0", () => {
  const startMs = Date.parse("2026-12-20T02:00:00Z");
  const progs = buildFallbackProgrammes("ch-1", "Cage Fury FC 163", "ufc", "PPV", startMs, startMs + 1000, 0, 0);
  assert.equal(progs.length, 1);
  assert.equal(progs[0].title, "Cage Fury FC 163");
  assert.equal(progs[0].start, new Date(startMs).toISOString());
  assert.equal(progs[0].stop, new Date(startMs + 3.0 * 3600_000).toISOString());
});

test("parseTitleTimestampMs respects explicit PT and UK defaults for solo AM/PM times", () => {
  // 2026-12-20T03:00:00Z is Dec 19 10:00 PM EST / 7:00 PM PST / Dec 20 03:00 AM GMT.
  const nowMs = Date.parse("2026-12-20T03:00:00Z");
  const ptMs = parseTitleTimestampMs("LIVE EVENT 10 - 7pm PT Fight Night", nowMs, "PPV");
  assert.equal(ptMs, Date.parse("2026-12-20T03:00:00Z"));
  const ukMs = parseTitleTimestampMs("LIVE EVENT 10 - 8pm Boxing Card", nowMs, "UK | Dazn Events");
  assert.equal(ukMs, Date.parse("2026-12-19T20:00:00Z"));
  assert.equal(hasExplicitCalendarDate("LIVE EVENT 10 - 9pm Cage Fury FC 163"), false);
  assert.equal(hasExplicitCalendarDate("DAZN US 30: Canelo vs Crawford @ 19 Dec 08:00 PM"), true);
});

test("normalizeEventDedupeKey strips leading solo times so mirrors merge", () => {
  const k1 = normalizeEventDedupeKey({ rawTitle: "LIVE EVENT 10 - 9pm Cage Fury FC 163", cleanTitle: "LIVE EVENT 10 - 9pm Cage Fury FC 163" } as any);
  const k2 = normalizeEventDedupeKey({ rawTitle: "PPV 4: Cage Fury FC 163", cleanTitle: "PPV 4: Cage Fury FC 163" } as any);
  assert.equal(k1, k2);
});

test("seen_unmatched_v1 suppresses stale undated and dateless solo-time slots past 24h without resurrecting", () => {
  resetMocks();
  const nowMs = Date.now();
  const undatedTitle = "PPV 1: Mystery Fight Card";
  const undatedUrl = "https://a.example.com/undated.m3u8";
  const soloTitle = "LIVE EVENT 10 - 9pm Cage Fury FC 163";
  const soloUrl = "https://a.example.com/solo.m3u8";
  const freshTitle = "PPV 2: Brand New Fight Card";
  const freshUrl = "https://a.example.com/fresh.m3u8";

  const undatedKey = fnv1aHexTest(`${undatedUrl}|${undatedTitle}`);
  const soloKey = fnv1aHexTest(`${soloUrl}|${soloTitle}`);
  const origUndatedFirst = nowMs - 30 * 3600_000;
  const origSoloFirst = nowMs - 16 * 3600_000;

  kvStore.set(
    "seen_unmatched_v1",
    JSON.stringify({
      storedAt: nowMs - 3600_000,
      value: {
        [undatedKey]: { firstSeen: origUndatedFirst, lastSeen: nowMs - 3600_000 },
        [soloKey]: { firstSeen: origSoloFirst, lastSeen: nowMs - 3600_000 },
      },
    }),
  );

  const m3u = [
    "#EXTM3U",
    `#EXTINF:-1 group-title="PPV",${undatedTitle}`,
    undatedUrl,
    `#EXTINF:-1 group-title="PPV",${soloTitle}`,
    soloUrl,
    `#EXTINF:-1 group-title="PPV",${freshTitle}`,
    freshUrl,
  ].join("\n");

  mockFetchImpl = (req) => ({
    status: 200,
    body: req.url.includes("tickarr") ? JSON.stringify({ events: [] }) : m3u,
  });
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

  const res = handle({
    path: "/ether/channels.json",
    settings: {
      m3uUrl: "https://example.com/stale.m3u",
      selectedGroups: ["PPV"],
      tickarrMode: "on",
      filterMode: "active_events",
      eventLeadHours: 12,
      eventAfterHours: 12,
    },
  });
  assert.equal(res.status, 200);
  const channels = (res.body as any).channels;
  assert.equal(channels.length, 1);
  assert.equal(channels[0].name, freshTitle);

  const saved = JSON.parse(kvStore.get("seen_unmatched_v1") || "{}").value;
  assert.equal(saved[undatedKey].firstSeen, origUndatedFirst);
  assert.ok(saved[undatedKey].lastSeen >= nowMs);
  assert.equal(saved[soloKey].firstSeen, origSoloFirst);
  assert.ok(saved[soloKey].lastSeen >= nowMs);
});

test("NON_LIVE_CUES filters out multiview and tailgate pre-show placeholders", () => {
  resetMocks();
  const m3u = [
    "#EXTM3U",
    '#EXTINF:-1 group-title="PPV",UFC 334: Multiview',
    "https://a.example.com/mv.m3u8",
    '#EXTINF:-1 group-title="PPV",LIVE EVENT 28 - 7PM AEW Saturday Tailgate Brawl',
    "https://a.example.com/tg.m3u8",
    '#EXTINF:-1 group-title="PPV",LIVE EVENT 29 - Canelo vs Crawford',
    "https://a.example.com/live.m3u8",
  ].join("\n");

  mockFetchImpl = (req) => ({
    status: 200,
    body: req.url.includes("tickarr") ? JSON.stringify({ events: [] }) : m3u,
  });
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

  const res = handle({
    path: "/ether/channels.json",
    settings: {
      m3uUrl: "https://example.com/cues.m3u",
      selectedGroups: ["PPV"],
      tickarrMode: "on",
      filterMode: "active_events",
    },
  });
  assert.equal(res.status, 200);
  const channels = (res.body as any).channels;
  assert.equal(channels.length, 1);
  assert.ok(channels[0].name.includes("Canelo vs. Crawford"));
});

test("live matched events slide programme stop forward and finished events snap back", () => {
  resetMocks();
  const nowMs = Date.now();
  const started3hAgoIso = new Date(nowMs - 3 * 3600 * 1000).toISOString();
  const m3u = [
    "#EXTM3U",
    '#EXTINF:-1 group-title="Soccer",Premier League: Arsenal vs. Chelsea',
    "https://a.example.com/arsenal.m3u8",
    '#EXTINF:-1 group-title="Soccer",Premier League: Liverpool vs. Everton',
    "https://a.example.com/liverpool.m3u8",
  ].join("\n");

  const scoreboardBody = JSON.stringify({
    leagues: [{ name: "Premier League", abbreviation: "EPL" }],
    events: [
      {
        id: "9990001",
        name: "Arsenal vs Chelsea",
        date: started3hAgoIso,
        status: { type: { state: "in", shortDetail: "88'" } },
        competitions: [
          {
            competitors: [
              { homeAway: "home", team: { displayName: "Arsenal", shortDisplayName: "Arsenal", abbreviation: "ARS" } },
              { homeAway: "away", team: { displayName: "Chelsea", shortDisplayName: "Chelsea", abbreviation: "CHE" } },
            ],
            broadcasts: [],
          },
        ],
      },
      {
        id: "9990002",
        name: "Liverpool vs Everton",
        date: started3hAgoIso,
        status: { type: { state: "post", shortDetail: "FT" } },
        competitions: [
          {
            competitors: [
              { homeAway: "home", team: { displayName: "Liverpool", shortDisplayName: "Liverpool", abbreviation: "LIV" } },
              { homeAway: "away", team: { displayName: "Everton", shortDisplayName: "Everton", abbreviation: "EVE" } },
            ],
            broadcasts: [],
          },
        ],
      },
    ],
  });

  mockFetchImpl = (req) => ({
    status: 200,
    body: req.url.includes("tickarr") ? JSON.stringify({ events: [] }) : m3u,
  });
  mockFetchManyImpl = (reqs) =>
    reqs.map((r) => ({
      status: 200,
      body: r.url.includes("eng.1/scoreboard") ? scoreboardBody : JSON.stringify({ events: [] }),
    }));
  // Bypass in-memory memEspn cache populated by earlier tests in this process.
  const loaded = loadEspnGames(nowMs, true);
  assert.equal(loaded.length, 2, "expected both mocked eng.1 scoreboard events to load");

  const chRes = handle({
    path: "/ether/channels.json",
    settings: {
      m3uUrl: "https://example.com/live.m3u",
      selectedGroups: ["Soccer"],
      tickarrMode: "off",
      filterMode: "active_events",
      eventLeadHours: 1,
      eventAfterHours: 1,
    },
  });
  assert.equal(chRes.status, 200);
  const channels = (chRes.body as any).channels;
  assert.equal(channels.length, 2);

  const ch1 = channels.find((c: any) => String(c.name).includes("Arsenal"));
  assert.ok(ch1, "expected Arsenal vs Chelsea channel");
  assert.equal(ch1.guideId, "espn.epl.9990001");
  const preProg1 = ch1.programmes.find((p: any) => String(p.title).startsWith("Pregame:"));
  assert.ok(preProg1, "expected pregame programme for Arsenal vs Chelsea");
  assert.doesNotMatch(`${preProg1.title} ${preProg1.description || ""}`, /Arsenal|Chelsea/i);
  const liveProg1 = ch1.programmes.find(
    (p: any) => !String(p.title).startsWith("Pregame:") && !String(p.title).startsWith("Postgame"),
  );
  assert.ok(liveProg1, "expected live programme for Arsenal vs Chelsea");
  assert.match(liveProg1.title, /Chelsea.*Arsenal/i);
  const stopMs1 = Date.parse(liveProg1.stop);
  assert.ok(
    stopMs1 >= nowMs + 115 * 60 * 1000 && stopMs1 <= nowMs + 130 * 60 * 1000,
    `expected sliding stop within [now+115m, now+130m], got ${liveProg1.stop}`,
  );

  const ch2 = channels.find((c: any) => String(c.name).includes("Liverpool"));
  assert.ok(ch2, "expected Liverpool vs Everton channel");
  assert.equal(ch2.guideId, "espn.epl.9990002");
  const liveProg2 = ch2.programmes.find(
    (p: any) => !String(p.title).startsWith("Pregame:") && !String(p.title).startsWith("Postgame"),
  );
  assert.ok(liveProg2, "expected main programme for Liverpool vs Everton");
  const stopMs2 = Date.parse(liveProg2.stop);
  assert.ok(
    stopMs2 <= nowMs + 60 * 1000,
    `expected post-event stop snapped to <= now+60s, got ${liveProg2.stop}`,
  );
  const postProg2 = ch2.programmes.find((p: any) => String(p.title).startsWith("Postgame & Replay:"));
  assert.ok(postProg2, "expected trailing Postgame & Replay programme for Liverpool vs Everton");
  assert.doesNotMatch(`${postProg2.title} ${postProg2.description || ""}`, /Liverpool|Everton/i);
  const postStopMs2 = Date.parse(postProg2.stop);
  assert.ok(
    postStopMs2 >= nowMs + 175 * 60 * 1000,
    `expected trailing postgame stop >= now+175m, got ${postProg2.stop}`,
  );
});

test("unmatched timestamped event pads trailing postgame programme even when eventAfterHours is 0", () => {
  resetMocks();
  const nowMs = Date.now();
  // UFC prelims duration is 1.25h; starting 60m ago keeps it active with eventAfterHours=0
  // while liveEnd is only 15m away, so trailing Postgame & Replay must pad to >= now+3h.
  const started60mAgo = new Date(nowMs - 60 * 60 * 1000);
  const dateLabel = new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
    .format(started60mAgo)
    .replace(",", "");
  const m3u = [
    "#EXTM3U",
    `#EXTINF:-1 group-title="PPV",UFC Prelims: Test Fighter A vs. Test Fighter B @ ${dateLabel} UTC`,
    "https://a.example.com/ufc-prelims.m3u8",
  ].join("\n");

  mockFetchImpl = () => ({ status: 200, body: m3u });
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

  const chRes = handle({
    path: "/ether/channels.json",
    settings: {
      m3uUrl: "https://example.com/live.m3u",
      selectedGroups: ["PPV"],
      tickarrMode: "off",
      filterMode: "active_events",
      eventLeadHours: 1,
      eventAfterHours: 0,
    },
  });
  assert.equal(chRes.status, 200);
  const channels = (chRes.body as any).channels;
  assert.equal(channels.length, 1);
  const ch = channels[0];
  const postProg = ch.programmes.find((p: any) => String(p.title).startsWith("Postgame & Replay:"));
  assert.ok(postProg, "expected trailing Postgame & Replay programme for unmatched event");
  const postStopMs = Date.parse(postProg.stop);
  assert.ok(
    postStopMs >= nowMs + 175 * 60 * 1000,
    `expected trailing postgame stop >= now+175m, got ${postProg.stop}`,
  );
});

test("overview route renders tabbed native dashboard with per-channel stream drawers and hostname-only endpoints", () => {
  resetMocks();
  const m3u = [
    "#EXTM3U",
    '#EXTINF:-1 group-title="NBA",NBA: Boston Celtics vs. Detroit Pistons 1080p',
    "https://user:secretpass@cdn.example.com:8443/sig/9f8e7d6c5b4a/live/12345.m3u8?custom_sig=topsecret987&expires=1999999999",
    '#EXTINF:-1 group-title="NBA",NBA: Miami Heat vs. Chicago Bulls 1080p',
    "not-a-valid-url/private-token/abc123",
  ].join("\n");
  mockFetchImpl = (req) => ({
    status: 200,
    body: req.url.includes("tickarr") ? JSON.stringify({ events: [] }) : m3u,
  });
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));
  const baseSettings = { m3uUrl: "https://example.com/live.m3u", selectedGroups: ["NBA"] };

  // Warm the lineup cache via /ether/channels.json first.
  const chRes = handle({ path: "/ether/channels.json", settings: baseSettings });
  assert.equal(chRes.status, 200);
  assert.equal((chRes.body as any).channels.length, 2);

  const liveRes = handle({ path: "/ether/view/overview", query: { tab: "live" }, settings: baseSettings });
  assert.equal(liveRes.status, 200);
  const liveBody = liveRes.body as any;
  assert.equal(liveBody.spec.specVersion, 1);
  assert.equal(liveBody.spec.body.some((b: any) => b.kind === "grid"), true);
  assert.equal(liveBody.spec.body.some((b: any) => b.kind === "widget" && b.widget === "ether.healthStrip"), true);
  const liveTabs = liveBody.spec.body.find((b: any) => b.kind === "frame" && b.frame === "ether.tabs");
  assert.ok(liveTabs, "expected ether.tabs frame");
  const repeat = liveTabs.blocks[0];
  assert.equal(repeat.kind, "repeat");
  assert.equal(repeat.items.$, "liveRows");
  assert.equal(repeat.blocks[0].widget, "ether.channelRow");
  const drawer = repeat.blocks[1].blocks.find((b: any) => b.kind === "frame" && b.frame === "ether.drawer");
  assert.ok(drawer, "expected ether.drawer frame");
  const streamTable = drawer.blocks.find((b: any) => b.kind === "table");
  assert.equal(streamTable.rows.$, "streamRows");

  const celticsRow = liveBody.data.liveRows.find((r: any) => String(r.name).includes("Boston Celtics"));
  assert.ok(celticsRow, "expected Boston Celtics live row");
  assert.equal(celticsRow.streamRows.length, 1);
  assert.equal(celticsRow.streamRows[0].endpoint, "cdn.example.com");

  const heatRow = liveBody.data.liveRows.find((r: any) => String(r.name).includes("Miami Heat"));
  assert.ok(heatRow, "expected Miami Heat live row");
  assert.equal(heatRow.streamRows.length, 1);
  assert.equal("endpoint" in heatRow.streamRows[0], false, "expected endpoint omitted for unparseable URL");

  const serialized = JSON.stringify(liveRes.body);
  for (const leak of ["secretpass", "9f8e7d6c5b4a", "topsecret987", "custom_sig", "1999999999", "12345.m3u8", "private-token", "abc123"]) {
    assert.equal(serialized.includes(leak), false, `expected overview response not to leak "${leak}"`);
  }

  const upRes = handle({ path: "/ether/view/overview", query: { tab: "upcoming" }, settings: baseSettings });
  assert.equal(upRes.status, 200);
  const upTabs = (upRes.body as any).spec.body.find((b: any) => b.kind === "frame" && b.frame === "ether.tabs");
  assert.equal(upTabs.blocks[0].kind, "repeat");
  assert.equal(upTabs.blocks[0].items.$, "upcomingRows");

  const srcRes = handle({ path: "/ether/view/overview", query: { tab: "sources" }, settings: baseSettings });
  assert.equal(srcRes.status, 200);
  const srcTabs = (srcRes.body as any).spec.body.find((b: any) => b.kind === "frame" && b.frame === "ether.tabs");
  assert.equal(srcTabs.blocks[0].kind, "panel");
  assert.equal(srcTabs.blocks[0].title, "$t:overview_source_health");
  assert.equal(srcTabs.blocks[1].title, "$t:refresh_timings");
  assert.equal((srcRes.body as any).data.sourceRows.length, 1);
});

test("extractStreamHostname returns only parsed hostname and undefined for invalid URLs", () => {
  assert.equal(extractStreamHostname("https://user:pass@CDN.Example.COM:8443/signed/path?tok=xyz"), "cdn.example.com");
  assert.equal(extractStreamHostname("http://198.51.100.10:8080/live/stream.ts"), "198.51.100.10");
  assert.equal(extractStreamHostname("http://[2001:db8::1]:8080/live.m3u8"), "2001:db8::1");
  assert.equal(extractStreamHostname("ftp://example.com/file.m3u8"), undefined);
  assert.equal(extractStreamHostname("not-a-url/secret"), undefined);
  assert.equal(extractStreamHostname("https://bad host/path"), undefined);
  assert.equal(extractStreamHostname(""), undefined);
});

test("tickarr team keys match city-only, State/St, and shorthand nickname feeds", () => {
  resetMocks();
  const nowMs = Date.now();
  const startIso = new Date(nowMs - 20 * 60 * 1000).toISOString();
  const m3u = [
    "#EXTM3U",
    '#EXTINF:-1 group-title="Events",Detroit @ Boston',
    "https://a.example.com/det-bos.m3u8",
    '#EXTINF:-1 group-title="Events",San Diego vs. Arizona State',
    "https://a.example.com/sd-asu.m3u8",
    '#EXTINF:-1 group-title="Events",Basketball: Knicks vs. Wolves (Knicks vs. Wolves)',
    "https://a.example.com/nyk-min.m3u8",
  ].join("\n");

  const tickarrBody = JSON.stringify({
    events: [
      {
        id: "t-nba-1",
        espn_event_id: "401990001",
        sport_slug: "basketball",
        league_slug: "nba",
        league_name: "NBA",
        away_team_name: "Detroit Pistons",
        away_team_short_name: "Pistons",
        away_team_abbr: "DET",
        home_team_name: "Boston Celtics",
        home_team_short_name: "Celtics",
        home_team_abbr: "BOS",
        start_time_utc: startIso,
        status: "in_progress",
        status_detail: "Q2 8:00",
      },
      {
        id: "t-ncaab-1",
        espn_event_id: "401990002",
        sport_slug: "basketball",
        league_slug: "ncaab",
        league_name: "NCAAB",
        away_team_name: "San Diego Toreros",
        away_team_short_name: "San Diego",
        away_team_abbr: "USD",
        home_team_name: "Arizona State Sun Devils",
        home_team_short_name: "Arizona St",
        home_team_abbr: "ASU",
        start_time_utc: startIso,
        status: "in_progress",
        status_detail: "1st 12:00",
      },
      {
        id: "t-nba-2",
        espn_event_id: "401990003",
        sport_slug: "basketball",
        league_slug: "nba",
        league_name: "NBA",
        away_team_name: "New York Knicks",
        away_team_short_name: "Knicks",
        away_team_abbr: "NYK",
        home_team_name: "Minnesota Timberwolves",
        home_team_short_name: "Timberwolves",
        home_team_abbr: "MIN",
        start_time_utc: startIso,
        status: "in_progress",
        status_detail: "Q1 5:00",
      },
    ],
  });

  mockFetchImpl = (req) => ({
    status: 200,
    body: req.url.includes("tickarr") ? tickarrBody : m3u,
  });
  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

  // Force fresh tickarr load bypassing in-memory cache from earlier tests.
  loadSchedules(nowMs, true, true);

  const chRes = handle({
    path: "/ether/channels.json",
    settings: {
      m3uUrl: "https://example.com/events.m3u",
      selectedGroups: ["Events"],
      tickarrMode: "on",
      filterMode: "active_events",
      eventLeadHours: 1,
      eventAfterHours: 1,
    },
  });
  assert.equal(chRes.status, 200);
  const channels = (chRes.body as any).channels;
  assert.equal(channels.length, 3);
  assert.ok(channels.some((c: any) => c.guideId === "espn.nba.401990001"), "expected Detroit @ Boston match");
  assert.ok(channels.some((c: any) => c.guideId === "espn.ncaab.401990002"), "expected San Diego vs. Arizona State match");
  assert.ok(channels.some((c: any) => c.guideId === "espn.nba.401990003"), "expected Knicks vs. Wolves match");
});

test("uses granted ether.livetv sources with opaque streamRef and hides raw refs in Overview", () => {
  resetMocks();
  const prevLiveTV = (globalThis as any).ether.livetv;
  const nowMs = Date.now();
  const startIso = new Date(nowMs - 15 * 60 * 1000).toISOString();

  (globalThis as any).ether.livetv = {
    sources: () => [
      {
        id: "src-infinity",
        name: "Infinity",
        kind: "xtream",
        priority: 1,
        channelCount: 10,
        groups: [
          { name: "USA | Sports", channels: 5, excluded: false },
          { name: "Live Pay-Per View", channels: 4, excluded: true },
          { name: "Adult 18+", channels: 1, adult: true, excluded: true },
        ],
      },
    ],
    channels: (sourceId: string, opts: any) => {
      assert.equal(sourceId, "src-infinity");
      assert.deepEqual(opts.groups, ["Live Pay-Per View"]);
      assert.equal(opts.limit, 200);
      assert.equal(opts.cursor, undefined);
      assert.equal("includeDisabled" in opts, false);
      return { channels: [
        {
          id: "ch1",
          sourceId,
          name: "NBA: Detroit Pistons at Boston Celtics",
          group: "Live Pay-Per View",
          enabled: true,
          excluded: true,
          streamRef: "livetv-ref://src-infinity/xt:4201",
        },
      ], nextCursor: "", truncated: false };
    },
  };

  try {
    mockFetchImpl = (req) => ({
      status: 200,
      body: req.url.includes("tickarr")
        ? JSON.stringify({
            events: [
              {
                id: "t-eth-1",
                espn_event_id: "401990123",
                sport_slug: "basketball",
                league_slug: "nba",
                league_name: "NBA",
                away_team_name: "Detroit Pistons",
                away_team_short_name: "Pistons",
                away_team_abbr: "DET",
                home_team_name: "Boston Celtics",
                home_team_short_name: "Celtics",
                home_team_abbr: "BOS",
                start_time_utc: startIso,
                status: "in_progress",
                status_detail: "Q2 8:00",
              },
            ],
          })
        : JSON.stringify({ events: [] }),
    });
    mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

    const optsRes = handle({
      path: "/ether/options/selectedGroups",
      settings: { hideAdultGroups: true },
    });
    assert.equal(optsRes.status, 200);
    const groupVals = (optsRes.body as any[]).map((g) => g.value);
    assert.ok(groupVals.includes("Live Pay-Per View"));
    assert.ok(groupVals.includes("USA | Sports"));
    assert.ok(!groupVals.includes("Adult 18+"));

    loadSchedules(nowMs, true, true);
    const chRes = handle({
      path: "/ether/channels.json",
      settings: {
        selectedGroups: ["Live Pay-Per View"],
        tickarrMode: "on",
        filterMode: "active_events",
        eventLeadHours: 1,
        eventAfterHours: 1,
      },
    });
    assert.equal(chRes.status, 200);
    const channels = (chRes.body as any).channels;
    assert.equal(channels.length, 1);
    assert.equal(channels[0].streamRef, "livetv-ref://src-infinity/xt:4201");
    assert.equal(channels[0].streamUrl, undefined);
    assert.equal(channels[0].streams[0].streamRef, "livetv-ref://src-infinity/xt:4201");
    assert.equal(channels[0].streams[0].url, undefined);

    const overviewRes = handle({
      path: "/ether/view/overview",
      query: { tab: "live" },
      settings: {
        selectedGroups: ["Live Pay-Per View"],
        tickarrMode: "on",
        filterMode: "active_events",
        eventLeadHours: 1,
        eventAfterHours: 1,
      },
    });
    assert.equal(overviewRes.status, 200);
    const jsonText = JSON.stringify(overviewRes.body);
    assert.ok(jsonText.includes("Infinity"), "expected friendly source name in overview");
    assert.ok(!jsonText.includes("livetv-ref://"), "overview must never expose raw livetv-ref URLs");
  } finally {
    (globalThis as any).ether.livetv = prevLiveTV;
  }
});

test("gracefully falls back when ether.livetv is undefined (older Ether hosts)", () => {
  resetMocks();
  const prevLiveTV = (globalThis as any).ether.livetv;
  delete (globalThis as any).ether.livetv;
  try {
    const cfg = resolveSourceConfig({ path: "/ether/test", settings: {} });
    assert.equal(cfg.hasAnySource, false);
    const testRes = handle({ path: "/ether/test", settings: {} });
    assert.equal(testRes.status, 200);
    assert.equal((testRes.body as any).ok, false);
  } finally {
    (globalThis as any).ether.livetv = prevLiveTV;
  }
});

test("isLikelyLiveEventGroup matches live sports/PPV groups and excludes linear/noise groups", () => {
  const shouldMatch = [
    "USA | ESPN+",
    "CA | TSN+",
    "CA | Sportsnet +",
    "UK | Sky Sports+",
    "USA | BIG10+",
    "USA | Flo Football 🏈",
    "USA | NWSL ⚽",
    "Live Pay-Per View 🎟️",
    "Major League Sports (Events)",
  ];
  for (const g of shouldMatch) {
    assert.equal(isLikelyLiveEventGroup(g), true, `expected match for ${g}`);
  }
  const shouldSkip = [
    "Fight Club 🥊",
    "Mainstream Sports Networks (Events)",
    "USA | NFL Teams 🏈",
    "USA | Sports ⚽",
    "24/7 | Signature ✨",
    "Replay | NBA",
  ];
  for (const g of shouldSkip) {
    assert.equal(isLikelyLiveEventGroup(g), false, `expected skip for ${g}`);
  }
});

test("Ether IPTV uses only manually selected groups and enabled channels", () => {
  resetMocks();
  const nowMs = Date.now();
  const startIso = new Date(nowMs - 30 * 60 * 1000).toISOString();
  const prevLiveTV = (globalThis as any).ether.livetv;
  (globalThis as any).ether.livetv = {
    sources() {
      return [
        {
          id: "src-infinity",
          name: "Infinity",
          kind: "xtream",
          priority: 1,
          channelCount: 4,
          groups: [
            { name: "Live Pay-Per View", channels: 1, excluded: true },
            { name: "USA | ESPN+", channels: 1, excluded: false },
            { name: "USA | Sports", channels: 1, excluded: false },
            { name: "Fight Club 🥊", channels: 1, excluded: true },
          ],
        },
      ];
    },
    channels(sourceId: string, opts: { groups?: string[]; cursor?: string; includeExcluded?: boolean }) {
      const requested = new Set(opts?.groups ?? []);
      if (requested.has("Live Pay-Per View") || requested.has("Fight Club 🥊")) {
        assert.equal(opts.includeExcluded, true, "manual selection of excluded group must request includeExcluded=true");
      } else {
        assert.equal(opts.includeExcluded, false, "non-excluded groups must request includeExcluded=false");
      }
      const all = [
        {
          id: "ch-ppv-1",
          sourceId,
          name: "NBA: Detroit Pistons at Boston Celtics",
          group: "Live Pay-Per View",
          enabled: true,
          excluded: true,
          streamRef: "livetv-ref://src-infinity/xt:4201",
        },
        {
          id: "ch-espn-1",
          sourceId,
          name: "NHL: Boston Bruins at Toronto Maple Leafs",
          group: "USA | ESPN+",
          enabled: true,
          excluded: false,
          streamRef: "livetv-ref://src-infinity/xt:4202",
        },
        {
          id: "ch-lin-1",
          sourceId,
          name: "NFL: Green Bay Packers at Chicago Bears",
          group: "USA | Sports",
          enabled: true,
          excluded: false,
          streamRef: "livetv-ref://src-infinity/xt:4203",
        },
        {
          id: "ch-lin-disabled",
          sourceId,
          name: "NFL: Green Bay Packers at Chicago Bears",
          group: "USA | Sports",
          enabled: false,
          excluded: false,
          streamRef: "livetv-ref://src-infinity/xt:disabled",
        },
        {
          id: "ch-fc-1",
          sourceId,
          name: "UFC 399: Fighter A vs. Fighter B",
          group: "Fight Club 🥊",
          enabled: true,
          excluded: true,
          streamRef: "livetv-ref://src-infinity/xt:4204",
        },
      ];
      if (opts.cursor === "page-2") {
        return { channels: all.filter((c) => c.enabled && requested.has(c.group)), nextCursor: "", truncated: false };
      }
      return {
        channels: all.filter((c) => !c.enabled && requested.has(c.group)),
        nextCursor: "page-2",
        truncated: true,
      };
    },
  };

  try {
    mockFetchImpl = (req) => ({
      status: 200,
      body: req.url.includes("tickarr")
        ? JSON.stringify({
            events: [
              {
                id: "t-auto-1",
                espn_event_id: "401991001",
                sport_slug: "basketball",
                league_slug: "nba",
                league_name: "NBA",
                away_team_name: "Detroit Pistons",
                away_team_short_name: "Pistons",
                away_team_abbr: "DET",
                home_team_name: "Boston Celtics",
                home_team_short_name: "Celtics",
                home_team_abbr: "BOS",
                start_time_utc: startIso,
                status: "in_progress",
                status_detail: "Q2 8:00",
              },
              {
                id: "t-auto-2",
                espn_event_id: "401991002",
                sport_slug: "hockey",
                league_slug: "nhl",
                league_name: "NHL",
                away_team_name: "Boston Bruins",
                away_team_short_name: "Bruins",
                away_team_abbr: "BOS",
                home_team_name: "Toronto Maple Leafs",
                home_team_short_name: "Maple Leafs",
                home_team_abbr: "TOR",
                start_time_utc: startIso,
                status: "in_progress",
                status_detail: "2nd 12:00",
              },
              {
                id: "t-auto-3",
                espn_event_id: "401991003",
                sport_slug: "football",
                league_slug: "nfl",
                league_name: "NFL",
                away_team_name: "Green Bay Packers",
                away_team_short_name: "Packers",
                away_team_abbr: "GB",
                home_team_name: "Chicago Bears",
                home_team_short_name: "Bears",
                home_team_abbr: "CHI",
                start_time_utc: startIso,
                status: "in_progress",
                status_detail: "Q3 5:00",
              },
            ],
          })
        : JSON.stringify({ events: [] }),
    });
    mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

    loadSchedules(nowMs, true, true);

    const selectedRes = handle({
      path: "/ether/channels.json",
      settings: {
        selectedGroups: ["USA | Sports"],
        tickarrMode: "on",
        filterMode: "active_events",
        eventLeadHours: 1,
        eventAfterHours: 1,
      },
    });
    assert.equal(selectedRes.status, 200);
    assert.deepEqual((selectedRes.body as any).channels.map((c: any) => c.streamRef), ["livetv-ref://src-infinity/xt:4203"]);

    const autoRes = handle({
      path: "/ether/channels.json",
      settings: { tickarrMode: "on", filterMode: "active_events", eventLeadHours: 1, eventAfterHours: 1 },
    });
    assert.equal(autoRes.status, 200);
    const autoRefs = ((autoRes.body as any).channels as any[]).map((c) => c.streamRef).sort();
    assert.deepEqual(autoRefs, [
      "livetv-ref://src-infinity/xt:4201",
      "livetv-ref://src-infinity/xt:4202",
    ], "default autoSelectLiveGroups must auto-select live/PPV groups from both enabled and granted excluded groups");

    // Manual selection of an excluded group still works and requests includeExcluded=true.
    const manualExclRes = handle({
      path: "/ether/channels.json",
      settings: {
        selectedGroups: ["Live Pay-Per View"],
        tickarrMode: "on",
        filterMode: "active_events",
        eventLeadHours: 1,
        eventAfterHours: 1,
      },
    });
    assert.equal(manualExclRes.status, 200);
    assert.deepEqual((manualExclRes.body as any).channels.map((c: any) => c.streamRef), ["livetv-ref://src-infinity/xt:4201"]);

    // /ether/options/selectedGroups labels excluded groups while keeping the raw group name as value.
    const optionsRes = handle({ path: "/ether/options/selectedGroups", settings: {} });
    assert.equal(optionsRes.status, 200);
    const options = optionsRes.body as Array<{ value: string; label: string }>;
    const ppvOpt = options.find((o) => o.value === "Live Pay-Per View");
    const espnOpt = options.find((o) => o.value === "USA | ESPN+");
    assert.equal(ppvOpt?.label, "Live Pay-Per View (excluded in Live TV)");
    assert.equal(espnOpt?.label, "USA | ESPN+");

    const testRes = handle({ path: "/ether/test", settings: {} });
    assert.equal(testRes.status, 200);
    assert.equal((testRes.body as any).ok, true);

    const offRes = handle({
      path: "/ether/channels.json",
      settings: { autoSelectLiveGroups: false, tickarrMode: "on", filterMode: "active_events" },
    });
    assert.equal(offRes.status, 200);
    assert.equal((offRes.body as any).channels.length, 0);

    // Legacy plain-array response without an explicit `enabled` field must still work (beta11-iptv-grants).
    (globalThis as any).ether.livetv = {
      sources: (globalThis as any).ether.livetv.sources,
      channels(sourceId: string, opts: { groups?: string[]; includeExcluded?: boolean }) {
        assert.equal(opts.includeExcluded, true);
        const requested = new Set(opts?.groups ?? []);
        return [
          {
            id: "ch-legacy-1",
            sourceId,
            name: "NBA: Detroit Pistons at Boston Celtics",
            group: "Live Pay-Per View",
            streamRef: "livetv-ref://src-infinity/xt:legacy1",
          },
          {
            id: "ch-legacy-off",
            sourceId,
            name: "NHL: Boston Bruins at Toronto Maple Leafs",
            group: "USA | ESPN+",
            enabled: false,
            streamRef: "livetv-ref://src-infinity/xt:legacyoff",
          },
        ].filter((c) => requested.has(c.group));
      },
    };
    const legacyRes = handle({
      path: "/ether/channels.json",
      settings: {
        selectedGroups: ["Live Pay-Per View", "USA | ESPN+"],
        tickarrMode: "on",
        filterMode: "active_events",
        eventLeadHours: 1,
        eventAfterHours: 1,
      },
    });
    assert.equal(legacyRes.status, 200);
    assert.deepEqual(
      (legacyRes.body as any).channels.map((c: any) => c.streamRef),
      ["livetv-ref://src-infinity/xt:legacy1"],
    );

  } finally {
    (globalThis as any).ether.livetv = prevLiveTV;
  }
});

test("unified handler routes Sports feed/screen endpoints and validates leagues/region", () => {
  resetMocks();
  const health = handle({ path: "/ether/health", settings: { leagues: ["nfl", "nba"], region: "ca" } });
  assert.equal(health.status, 200);
  assert.equal((health.body as any).feed, "sports");
  assert.deepEqual((health.body as any).leagues, ["nfl", "nba"]);
  assert.equal((health.body as any).region, "ca");

  const badCfg = handle({
    method: "POST",
    path: "/ether/configure",
    body: { settings: { leagues: ["not-a-league"], region: "mars" } },
  });
  assert.equal(badCfg.status, 200);
  assert.ok((badCfg.body as any).errors.leagues);
  assert.ok((badCfg.body as any).errors.region);

  const okCfg = handle({
    method: "POST",
    path: "/ether/configure",
    body: { settings: { leagues: ["nfl", "epl"], region: "us" } },
  });
  assert.equal(okCfg.status, 200);
  assert.deepEqual((okCfg.body as any).errors, {});

  // publishLiveEvents: false suppresses /ether/v1/live/sports/events with zero outbound calls.
  const suppressed = handle({
    method: "GET",
    path: "/ether/v1/live/sports/events",
    settings: { publishLiveEvents: false },
  });
  assert.equal(suppressed.status, 200);
  assert.deepEqual(suppressed.body, { events: [], nextPollSec: 60 });
  assert.equal(fetchCalls.length, 0);

  mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [], children: [] }) }));
  const eventsRes = handle({
    method: "GET",
    path: "/ether/v1/live/sports/events",
    query: { league: "nfl" },
    settings: { leagues: ["nfl"], region: "us" },
  });
  assert.equal(eventsRes.status, 200);
  assert.ok(Array.isArray((eventsRes.body as any).events));

  const standingsRes = handle({
    method: "GET",
    path: "/ether/v1/live/sports/standings",
    query: { league: "nfl" },
    settings: { leagues: ["nfl"], region: "us" },
  });
  assert.equal(standingsRes.status, 200);
  assert.ok(Array.isArray((standingsRes.body as any).tables));

  const entitiesRes = handle({
    method: "GET",
    path: "/ether/v1/live/sports/entities",
    query: { kind: "team", league: "nfl" },
    settings: { leagues: ["nfl"], region: "us" },
  });
  assert.equal(entitiesRes.status, 200);
  assert.ok(Array.isArray((entitiesRes.body as any).entities));

  const links404 = handle({
    method: "POST",
    path: "/ether/v1/screens/sports/sources/game-links",
    body: { args: { event: "event:community.live-events:sports:unknown-1" } },
  });
  assert.equal(links404.status, 404);
});

test("settings schema is organized with valid i18n keys, broadcastDisplay default, and Overview drawer broadcast", () => {
  const schema = JSON.parse(readFileSync(new URL("../settings.schema.json", import.meta.url), "utf8"));
  const strings = JSON.parse(readFileSync(new URL("../i18n/en.json", import.meta.url), "utf8"));

  const missing: string[] = [];
  const collectRefs = (val: unknown) => {
    if (typeof val === "string" && val.startsWith("$t:")) {
      const key = val.slice(3);
      if (!(key in strings)) missing.push(key);
    } else if (Array.isArray(val)) {
      val.forEach(collectRefs);
    } else if (val && typeof val === "object") {
      Object.values(val).forEach(collectRefs);
    }
  };
  collectRefs(schema);
  assert.deepEqual(missing, [], `missing i18n keys: ${missing.join(", ")}`);

  const groupIds = schema.groups.map((g: any) => g.id);
  assert.deepEqual(groupIds, ["sports_feed", "channel_groups", "lineup", "lineup_advanced", "manual_sources"]);
  const manual = schema.groups.find((g: any) => g.id === "manual_sources");
  assert.equal(manual.advanced, true);

  const allFields = schema.groups.flatMap((g: any) => g.fields);
  const bcast = allFields.find((f: any) => f.key === "broadcastDisplay");
  assert.equal(bcast?.default, "vela_only");
  assert.equal(allFields.find((f: any) => f.key === "televisedOnly"), undefined);

  const badBcast = handle({
    method: "POST",
    path: "/ether/configure",
    body: { settings: { broadcastDisplay: "invalid" } },
  });
  assert.equal(badBcast.status, 200);
  assert.ok((badBcast.body as any).errors.broadcastDisplay);

  const okBcast = handle({
    method: "POST",
    path: "/ether/configure",
    body: { settings: { broadcastDisplay: "live_only" } },
  });
  assert.equal(okBcast.status, 200);
  assert.deepEqual((okBcast.body as any).errors, {});

  resetMocks();
  const ov = handle({
    path: "/ether/view/overview",
    settings: { leagues: ["nfl", "nba"], region: "ca", m3uUrl: "https://example.com/list.m3u" },
  });
  assert.equal(ov.status, 200);
  const healthItems = (ov.body as any).data.healthItems as { label: string; value: string }[];
  const sportsHealth = healthItems.find((h) => h.label === "Sports feed");
  assert.equal(sportsHealth?.value, "2 leagues · CA");
  const specStr = JSON.stringify((ov.body as any).spec);
  assert.match(specStr, /\$t:drawer_broadcast/);
});

test("parseTitleTimestampMs parses tz-less 24h dates and explicit years, and filters layup lines", () => {
  const nowMs = Date.parse("2026-12-25T23:55:00Z");

  const clubber = parseTitleTimestampMs(
    "Clubber 20: Doncaster Knights vs. Worcester Warriors (Champ Rugby, Round 7) - @ Nov 7 15:00",
    nowMs,
    "Live | Clubber.ie",
  );
  assert.equal(clubber, Date.parse("2026-11-07T15:00:00Z"));
  assert.ok(clubber !== null && nowMs - clubber > 30 * 86400000, "Clubber Nov 7 slot must be expired");

  const spfl = parseTitleTimestampMs(
    "Scottish Premiership 02: Dundee FC vs. Aberdeen FC: Saturday, 15 February 2025 15:00",
    nowMs,
    "Live | SPFL",
  );
  assert.equal(spfl, Date.parse("2025-02-15T15:00:00Z"));
  assert.ok(spfl !== null && nowMs - spfl > 365 * 86400000, "SPFL 2025 slot must keep explicit year and be expired");

  assert.equal(isPlaceholderOrNonLive("ESPN+ 10: NBA Layup Lines @", false), true);
  assert.equal(isPlaceholderOrNonLive("NBA: Pre-game Shootaround", false), true);
});

test("auto-selects live groups independently across Ether and M3U providers", () => {
  resetMocks();
  const prevLiveTV = (globalThis as any).ether.livetv;
  try {
    (globalThis as any).ether.livetv = {
      sources: () => [
        {
          id: "eth-1",
          name: "Ether Src",
          kind: "xtream",
          groups: [{ name: "CA | NHL Center Ice", count: 1, excluded: false }],
        },
      ],
      channels: () => ({
        channels: [
          {
            id: "ch-nhl",
            sourceId: "eth-1",
            name: "NHL Center Ice 1: Bruins vs Leafs",
            group: "CA | NHL Center Ice",
            enabled: true,
            streamRef: "livetv-ref://eth-1/xt:101",
          },
        ],
        nextCursor: "",
        truncated: false,
      }),
    };
    const m3u = [
      "#EXTM3U",
      '#EXTINF:-1 group-title="USA | NBA League Pass",NBA League Pass 1: Celtics vs Lakers',
      "https://b.example.com/nba.m3u8",
    ].join("\n");
    mockFetchImpl = (req) => ({
      status: 200,
      body: req.url.includes("tickarr") ? JSON.stringify({ events: [] }) : m3u,
    });
    mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

    const res = handle({
      path: "/ether/channels.json",
      settings: {
        m3uUrl: "https://b.example.com/list.m3u",
        selectedGroups: [],
        autoSelectLiveGroups: true,
        sourceStrategy: "combine",
        filterMode: "all",
      },
    });
    assert.equal(res.status, 200);
    const names = ((res.body as any).channels as { name: string }[]).map((c) => c.name);
    assert.ok(names.some((n) => n.includes("Bruins vs. Leafs") || n.includes("NHL")), `expected NHL channel, got ${names.join(", ")}`);
    assert.ok(names.some((n) => n.includes("Celtics vs. Lakers") || n.includes("NBA")), `expected NBA channel, got ${names.join(", ")}`);
  } finally {
    (globalThis as any).ether.livetv = prevLiveTV;
  }
});

test("failover continues to backup provider when primary auto-selection finds zero event feeds", () => {
  resetMocks();
  const prevLiveTV = (globalThis as any).ether.livetv;
  try {
    (globalThis as any).ether.livetv = {
      sources: () => [
        {
          id: "eth-empty",
          name: "Primary",
          kind: "xtream",
          groups: [{ name: "USA | Movies", count: 10, excluded: false }],
        },
      ],
      channels: () => ({ channels: [], nextCursor: "" }),
    };
    const backupM3u = [
      "#EXTM3U",
      '#EXTINF:-1 group-title="USA | NBA League Pass",NBA League Pass 1: Knicks vs Heat',
      "https://backup.example.com/nba.m3u8",
    ].join("\n");
    mockFetchImpl = (req) => ({
      status: 200,
      body: req.url.includes("tickarr") ? JSON.stringify({ events: [] }) : backupM3u,
    });
    mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

    const res = handle({
      path: "/ether/channels.json",
      settings: {
        m3uUrl: "https://backup.example.com/list.m3u",
        selectedGroups: [],
        autoSelectLiveGroups: true,
        sourceStrategy: "failover",
        filterMode: "all",
      },
    });
    assert.equal(res.status, 200);
    assert.ok(fetchCalls.some((u) => u.includes("backup.example.com/list.m3u")), "backup M3U must be fetched");
    const channels = (res.body as any).channels as { name: string }[];
    assert.equal(channels.length, 1);
    assert.ok(channels[0].name.includes("Knicks") || channels[0].name.includes("Heat"));
  } finally {
    (globalThis as any).ether.livetv = prevLiveTV;
  }
});

test("M3U cold-start lineup cache key stays stable after auto-discovery", () => {
  resetMocks();
  const prevLiveTV = (globalThis as any).ether.livetv;
  delete (globalThis as any).ether.livetv;
  try {
    const m3u = [
      "#EXTM3U",
      '#EXTINF:-1 group-title="USA | NBA League Pass",NBA League Pass 1: Nuggets vs Suns',
      "https://m3u.example.com/nuggets.m3u8",
    ].join("\n");
    mockFetchImpl = (req) => ({
      status: 200,
      body: req.url.includes("tickarr") ? JSON.stringify({ events: [] }) : m3u,
    });
    mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

    const settings = {
      m3uUrl: "https://m3u.example.com/list.m3u",
      selectedGroups: [],
      autoSelectLiveGroups: true,
      filterMode: "all",
    };
    const first = handle({ path: "/ether/channels.json", settings });
    assert.equal(first.status, 200);
    assert.equal(((first.body as any).channels as any[]).length, 1);

    const ov = handle({ path: "/ether/view/overview", settings });
    assert.equal(ov.status, 200);
    const liveRows = (ov.body as any).data.liveRows as any[];
    const upcomingRows = (ov.body as any).data.upcomingRows as any[];
    assert.equal(liveRows.length + upcomingRows.length, 1, "Overview must see cached lineup immediately after first refresh");

    const playlistFetchesBefore = fetchCalls.filter((u) => u.includes("m3u.example.com/list.m3u")).length;
    const second = handle({ path: "/ether/channels.json", settings });
    assert.equal(second.status, 200);
    const playlistFetchesAfter = fetchCalls.filter((u) => u.includes("m3u.example.com/list.m3u")).length;
    assert.equal(playlistFetchesAfter, playlistFetchesBefore, "second call must hit lineup cache without refetching playlist");
  } finally {
    (globalThis as any).ether.livetv = prevLiveTV;
  }
});

test("options route honors Ether provider adult flag when hideAdultGroups is enabled", () => {
  resetMocks();
  const prevLiveTV = (globalThis as any).ether.livetv;
  try {
    (globalThis as any).ether.livetv = {
      sources: () => [
        {
          id: "eth-adult",
          name: "AdultTest",
          kind: "xtream",
          groups: [
            { name: "Premium Events", count: 5, excluded: false, adult: true },
            { name: "USA | NBA League Pass", count: 10, excluded: false, adult: false },
          ],
        },
      ],
      channels: () => ({ channels: [], nextCursor: "" }),
    };

    const hidden = handle({
      path: "/ether/options/selectedGroups",
      settings: { hideAdultGroups: true },
    });
    assert.equal(hidden.status, 200);
    const hiddenVals = ((hidden.body as any) as { value: string }[]).map((o) => o.value);
    assert.ok(!hiddenVals.includes("Premium Events"), "adult-flagged group must be hidden");
    assert.ok(hiddenVals.includes("USA | NBA League Pass"));

    const shown = handle({
      path: "/ether/options/selectedGroups",
      settings: { hideAdultGroups: false },
    });
    assert.equal(shown.status, 200);
    const shownVals = ((shown.body as any) as { value: string }[]).map((o) => o.value);
    assert.ok(shownVals.includes("Premium Events"), "adult-flagged group must appear when hideAdultGroups is false");
  } finally {
    (globalThis as any).ether.livetv = prevLiveTV;
  }
});

test("options route preserves external M3U group sharing name with adult-flagged Ether group", () => {
  resetMocks();
  const prevLiveTV = (globalThis as any).ether.livetv;
  try {
    (globalThis as any).ether.livetv = {
      sources: () => [
        {
          id: "eth-mixed-adult",
          name: "EtherMixed",
          kind: "xtream",
          groups: [
            { name: "Premium Events", count: 5, excluded: true, adult: true },
            { name: "Hidden Adult Only", count: 3, excluded: true, adult: true },
          ],
        },
      ],
      channels: () => ({ channels: [], nextCursor: "" }),
    };
    const m3u = [
      "#EXTM3U",
      '#EXTINF:-1 group-title="Premium Events",NBA: Lakers vs Warriors',
      "https://ext.example.com/premium.m3u8",
    ].join("\n");
    mockFetchImpl = (req) => ({
      status: 200,
      body: req.url.includes("tickarr") ? JSON.stringify({ events: [] }) : m3u,
    });
    mockFetchManyImpl = (reqs) => reqs.map(() => ({ status: 200, body: JSON.stringify({ events: [] }) }));

    const settings = {
      m3uUrl: "https://ext.example.com/list.m3u",
      hideAdultGroups: true,
      selectedGroups: [],
      autoSelectLiveGroups: true,
      filterMode: "all",
    };
    const refresh = handle({ path: "/ether/channels.json", settings });
    assert.equal(refresh.status, 200);

    const opts = handle({ path: "/ether/options/selectedGroups", settings });
    assert.equal(opts.status, 200);
    const items = opts.body as { value: string; label: string }[];
    const shared = items.find((o) => o.value === "Premium Events");
    assert.ok(shared, "shared non-adult M3U group must stay selectable in options");
    assert.equal(shared.label, "Premium Events");
    assert.ok(!items.some((o) => o.value === "Hidden Adult Only"), "Ether-only adult group must remain hidden");
  } finally {
    (globalThis as any).ether.livetv = prevLiveTV;
  }
});

test("Overview nowPlaying gates broadcastLabel by broadcastDisplay while preserving drawer field", () => {
  resetMocks();
  const prevLiveTV = (globalThis as any).ether.livetv;
  delete (globalThis as any).ether.livetv;
  try {
    const nowMs = Date.now();
    const liveStartIso = new Date(nowMs - 30 * 60 * 1000).toISOString();
    const upcomingStartIso = new Date(nowMs + 2 * 3600 * 1000).toISOString();
    const m3u = [
      "#EXTM3U",
      '#EXTINF:-1 group-title="NBA",NBA: Boston Celtics vs. Miami Heat',
      "https://bcast.example.com/live.m3u8",
      '#EXTINF:-1 group-title="NBA",NBA: Denver Nuggets vs. Dallas Mavericks',
      "https://bcast.example.com/upcoming.m3u8",
    ].join("\n");
    const espnEvents = [
      {
        id: "g-live",
        name: "Boston Celtics at Miami Heat",
        date: liveStartIso,
        status: { type: { state: "in", shortDetail: "Q2 5:00" } },
        competitions: [
          {
            date: liveStartIso,
            startDate: liveStartIso,
            status: { type: { state: "in", shortDetail: "Q2 5:00" } },
            broadcasts: [{ names: ["ESPN"] }],
            competitors: [
              { homeAway: "away", score: "50", team: { displayName: "Boston Celtics", shortDisplayName: "Celtics", name: "Celtics", abbreviation: "BOS" } },
              { homeAway: "home", score: "48", team: { displayName: "Miami Heat", shortDisplayName: "Heat", name: "Heat", abbreviation: "MIA" } },
            ],
          },
        ],
      },
      {
        id: "g-up",
        name: "Denver Nuggets at Dallas Mavericks",
        date: upcomingStartIso,
        status: { type: { state: "pre", shortDetail: "8:00 PM ET" } },
        competitions: [
          {
            date: upcomingStartIso,
            startDate: upcomingStartIso,
            status: { type: { state: "pre", shortDetail: "8:00 PM ET" } },
            broadcasts: [{ names: ["TNT"] }],
            competitors: [
              { homeAway: "away", team: { displayName: "Denver Nuggets", shortDisplayName: "Nuggets", name: "Nuggets", abbreviation: "DEN" } },
              { homeAway: "home", team: { displayName: "Dallas Mavericks", shortDisplayName: "Mavericks", name: "Mavericks", abbreviation: "DAL" } },
            ],
          },
        ],
      },
    ];
    mockFetchImpl = (req) => ({
      status: 200,
      body: req.url.includes("tickarr") ? JSON.stringify({ events: [] }) : m3u,
    });
    mockFetchManyImpl = (reqs) =>
      reqs.map((r) => ({
        status: 200,
        body: r.url.includes("basketball/nba/scoreboard")
          ? JSON.stringify({ events: espnEvents })
          : JSON.stringify({ events: [] }),
      }));
    loadEspnGames(nowMs, true);

    const base = {
      m3uUrl: "https://bcast.example.com/list.m3u",
      selectedGroups: ["NBA"],
      tickarrMode: "off",
      filterMode: "all",
      eventLeadHours: 6,
    };

    const warm = handle({ path: "/ether/channels.json", settings: base });
    assert.equal(warm.status, 200);
    assert.equal(((warm.body as any).channels as any[]).length, 2);

    const velaOnly = handle({ path: "/ether/view/overview", settings: { ...base, broadcastDisplay: "vela_only" } });
    const vLive = ((velaOnly.body as any).data.liveRows as any[])[0];
    const vUp = ((velaOnly.body as any).data.upcomingRows as any[])[0];
    assert.ok(!String(vLive.nowPlaying).includes("ESPN"), `vela_only live nowPlaying must omit broadcast: ${vLive.nowPlaying}`);
    assert.ok(!String(vUp.nowPlaying).includes("TNT"), `vela_only upcoming nowPlaying must omit broadcast: ${vUp.nowPlaying}`);
    assert.equal(vLive.broadcastLabel, "ESPN");
    assert.equal(vUp.broadcastLabel, "TNT");

    const liveOnly = handle({ path: "/ether/view/overview", settings: { ...base, broadcastDisplay: "live_only" } });
    const lLive = ((liveOnly.body as any).data.liveRows as any[])[0];
    const lUp = ((liveOnly.body as any).data.upcomingRows as any[])[0];
    assert.ok(String(lLive.nowPlaying).includes("ESPN"), `live_only live nowPlaying must include broadcast: ${lLive.nowPlaying}`);
    assert.ok(!String(lUp.nowPlaying).includes("TNT"), `live_only upcoming nowPlaying must omit broadcast: ${lUp.nowPlaying}`);

    const statusMode = handle({ path: "/ether/view/overview", settings: { ...base, broadcastDisplay: "status" } });
    const aLive = ((statusMode.body as any).data.liveRows as any[])[0];
    const aUp = ((statusMode.body as any).data.upcomingRows as any[])[0];
    assert.ok(String(aLive.nowPlaying).includes("ESPN"), `status live nowPlaying must include broadcast: ${aLive.nowPlaying}`);
    assert.ok(String(aUp.nowPlaying).includes("TNT"), `status upcoming nowPlaying must include broadcast: ${aUp.nowPlaying}`);
  } finally {
    (globalThis as any).ether.livetv = prevLiveTV;
  }
});
