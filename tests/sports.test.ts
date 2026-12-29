import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";

import { CacheSweep, KvCache } from "../src/sports/cache.ts";
import { isCloseGame } from "../src/sports/close.ts";
import type {
  EntitiesResponse,
  EventsResponse,
  HostedEtherGlobal,
  HostFetchBatchResult,
  HostFetchRequest,
  HostFetchResponse,
  LiveEventDetail,
  StandingsResponse,
} from "../src/sports/contract.ts";
import { buildMatchHints, extractBroadcasts } from "../src/sports/hints.ts";
import { DEFAULT_LEAGUES } from "../src/sports/leagues.ts";
import { createSportsHandler } from "../src/sports/handler.ts";
import type { SportsProvider } from "../src/sports/providers/types.ts";

function loadFixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

function loadJSON(relPath: string): unknown {
  return JSON.parse(readFileSync(new URL(relPath, import.meta.url), "utf8"));
}

const FIXTURES: Record<string, string> = {
  "football/nfl/scoreboard": loadFixture("scoreboard-nfl.json"),
  "basketball/nba/scoreboard": loadFixture("scoreboard-nba.json"),
  "hockey/nhl/scoreboard": loadFixture("scoreboard-nhl.json"),
  "soccer/eng.1/scoreboard": loadFixture("scoreboard-epl.json"),
  "racing/leaderboard?league=f1": loadFixture("scoreboard-f1.json"),
  "golf/leaderboard?league=pga": loadFixture("scoreboard-pga.json"),
  "mma/ufc/scoreboard": loadFixture("scoreboard-ufc.json"),
  "football/nfl/summary?event=401873066": loadFixture("summary-nfl.json"),
  "basketball/nba/summary?event=401910023": loadFixture("summary-nba.json"),
  "soccer/eng.1/summary?event=401879234": loadFixture("summary-epl.json"),
  "football/nfl/teams": loadFixture("teams-nfl.json"),
  "soccer/eng.1/teams": loadFixture("teams-epl.json"),
  "football/nfl/standings": loadFixture("standings-nfl.json"),
  "basketball/nba/standings": loadFixture("standings-nba.json"),
  "hockey/nhl/standings": loadFixture("standings-nhl.json"),
  "soccer/eng.1/standings": loadFixture("standings-epl.json"),
  "racing/f1/standings": loadFixture("standings-f1.json"),
};

interface MockHostControls {
  ether: HostedEtherGlobal;
  kv: Map<string, string>;
  counts: { reads: number; writes: number; deletes: number; scans: number };
  urls: string[];
  batchCalls: Array<{ count: number; concurrency?: number }>;
  setNow(ms: number): void;
  advance(ms: number): void;
  now(): number;
  setSettings(next: Record<string, unknown>): void;
}

function createMockHost(options?: {
  settings?: Record<string, unknown>;
  nowMs?: number;
  httpOverride?: (req: HostFetchRequest) => HostFetchBatchResult | null;
  maxKeys?: number;
}): MockHostControls {
  let settings: Record<string, unknown> = options?.settings ?? {
    leagues: ["nfl", "nba", "nhl", "epl", "f1", "pga", "ufc"],
    region: "us",
  };
  let currentNow = options?.nowMs ?? Date.parse("2026-11-22T15:15:00.000Z");
  const kv = new Map<string, string>();
  const counts = { reads: 0, writes: 0, deletes: 0, scans: 0 };
  const urls: string[] = [];
  const batchCalls: Array<{ count: number; concurrency?: number }> = [];

  const resolveRequest = (req: HostFetchRequest): HostFetchBatchResult => {
    urls.push(req.url);
    if (options?.httpOverride) {
      const override = options.httpOverride(req);
      if (override !== null) return override;
    }
    const u = new URL(req.url);
    // Reject multi-day ranges on team sports, matching live ESPN API behavior.
    const datesParam = u.searchParams.get("dates") || "";
    const isRange = datesParam.includes("-");
    const isMultiDaySport =
      u.pathname.includes("/racing/") ||
      u.pathname.includes("/golf/") ||
      u.pathname.includes("/mma/ufc/");
    if (isRange && !isMultiDaySport) {
      return { status: 400, headers: {}, body: '{"message":"Bad Request"}' };
    }

    const withQuery = u.pathname +
      (u.searchParams.get("event")
        ? `?event=${u.searchParams.get("event")}`
        : u.searchParams.get("league")
          ? `?league=${u.searchParams.get("league")}`
          : "");
    for (const [suffix, body] of Object.entries(FIXTURES)) {
      if (withQuery.endsWith(suffix) || u.pathname.endsWith(suffix)) {
        return { status: 200, headers: { "content-type": "application/json" }, body };
      }
    }
    return { status: 404, headers: {}, body: '{"message":"Not Found"}' };
  };

  const ether: HostedEtherGlobal = {
    settings: {
      get: () => settings,
    },
    kv: {
      get: (k) => {
        counts.reads++;
        return kv.get(k) ?? null;
      },
      put: (k, v) => {
        counts.writes++;
        if (options?.maxKeys && !kv.has(k) && kv.size >= options.maxKeys) throw new Error("KV quota exceeded");
        kv.set(k, v);
      },
      delete: (k) => {
        counts.deletes++;
        kv.delete(k);
      },
      list: (prefix = "") => {
        counts.scans++;
        return [...kv.keys()].filter((k) => k.startsWith(prefix));
      },
    },
    http: {
      fetch: (req) => {
        const res = resolveRequest(req);
        if ("error" in res) throw res.error;
        return res as HostFetchResponse;
      },
      fetchMany: (reqs, opts) => {
        batchCalls.push({ count: reqs.length, concurrency: opts?.concurrency });
        return reqs.map(resolveRequest);
      },
    },
    log: () => {},
  };

  return {
    ether,
    kv,
    counts,
    urls,
    batchCalls,
    setNow: (ms) => {
      currentNow = ms;
    },
    advance: (ms) => {
      currentNow += ms;
    },
    now: () => currentNow,
    setSettings: (next) => {
      settings = next;
    },
  };
}

// Mirror of internal/plugins/manifest.go LintCopy for offline verification.
function lintCopy(s: string, max: number): string | null {
  const trimmed = s.trim();
  if (max > 0 && [...trimmed].length > max) return `longer than ${max}`;
  if (/[—–]/.test(trimmed)) return "contains em/en dash";
  if (trimmed.includes("!")) return "contains exclamation mark";
  if (/\b(simply|just|easily)\b/i.test(trimmed)) return "contains banned word";
  const firstLetter = /\p{L}/u.exec(trimmed)?.[0];
  if (firstLetter && firstLetter === firstLetter.toLowerCase() && firstLetter !== firstLetter.toUpperCase()) {
    return "must use sentence case";
  }
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 3) {
    let caps = 0;
    for (const w of words) {
      const ch = w[0];
      if (ch && ch === ch.toUpperCase() && ch !== ch.toLowerCase()) caps++;
    }
    if (caps * 3 > words.length * 2) return "must not be Title Case";
  }
  return null;
}

test("manifest, settings schema, i18n, and 18 default leagues satisfy contract and copy rules", () => {
  const manifest = loadJSON("../manifest.json") as any;
  const schema = loadJSON("../settings.schema.json") as any;
  const en = loadJSON("../i18n/en.json") as Record<string, string>;

  assert.equal(manifest.id, "org.ether.sports");
  assert.equal(manifest.ether.kind, "extension");
  assert.deepEqual(manifest.ether.capabilities, ["live_events", "screens"]);
  assert.equal(manifest.ether.runtime.kind, "hosted");
  assert.equal(manifest.ether.runtime.entry, "src/plugin.ts");
  assert.equal(manifest.version, "2.2.0");
  assert.equal(manifest.minEther, "0.3.21");
  assert.equal(manifest.ether.author.name, "drondeseries");
  assert.equal(manifest.ether.permissions.livetv, undefined);
  assert.equal(manifest.ether.contributes.channels, undefined);
  assert.equal(manifest.ether.schedule, undefined, "plugin must never declare a background schedule");
  for (const host of [
    "site.api.espn.com",
    "site.web.api.espn.com",
    "a.espncdn.com",
    "www.espn.com",
    "www.sync2cal.com",
    "openboxing.org",
  ]) {
    assert.ok(manifest.ether.permissions.network.includes(host), `missing network host ${host}`);
  }

  // Live feed contribution (spec A1)
  assert.equal(manifest.ether.contributes.liveFeeds.length, 1);
  const feed = manifest.ether.contributes.liveFeeds[0];
  assert.equal(feed.id, "sports");
  assert.ok(feed.minIntervalSec >= 10);
  assert.deepEqual(feed.entityKinds, ["team"]);

  // Screen contribution
  assert.equal(manifest.ether.contributes.screens.length, 1);
  const screen = manifest.ether.contributes.screens[0];
  assert.equal(screen.id, "sports");
  assert.equal(screen.icon, "trophy");
  // The screen is documents (docs/plugin-screens.md); its surfaces are the
  // player overlays, the alert toast and the Home row.
  assert.equal(screen.sections, undefined, "0.3.19 sections are gone");
  assert.deepEqual(screen.pages, {
    index: "screens/sports.json",
    game: "screens/game.json",
  });
  assert.deepEqual(
    manifest.ether.contributes.surfaces.map((s: any) => `${s.id}:${s.presentation}`),
    ["scorebug:playerOverlay", "ticker:playerOverlay", "alert:toast", "tonight:homeRow"],
  );

  // All 18 default leagues configured in settings schema and registry
  assert.equal(DEFAULT_LEAGUES.length, 18);
  const allFields = Array.isArray(schema.fields)
    ? schema.fields
    : (schema.groups || []).flatMap((g: any) => g.fields || []);
  const leaguesField = allFields.find((f: any) => f.key === "leagues");
  assert.equal(leaguesField.kind, "multiSelect");
  assert.equal(leaguesField.default.length, 18);
  assert.equal(leaguesField.options.length, 18);
  assert.deepEqual(
    leaguesField.default,
    DEFAULT_LEAGUES.map((l) => l.id),
  );

  // Every $t: reference exists in en, and passes LintCopy
  const refs = new Set<string>();
  const walk = (node: unknown) => {
    if (typeof node === "string" && node.startsWith("$t:")) {
      refs.add(node.slice(3));
    } else if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (node && typeof node === "object") {
      Object.values(node).forEach(walk);
    }
  };
  walk(manifest);
  walk(schema);

  for (const key of refs) {
    assert.ok(key in en, `missing en.json key ${key}`);
    const maxLen = key.endsWith("_hint") ? 120 : key === "summary" ? 80 : 40;
    const problem = lintCopy(en[key], maxLen);
    assert.equal(problem, null, `en.json[${key}] failed LintCopy: ${problem} (${en[key]})`);
    if (key.endsWith("_hint")) {
      assert.ok(!en[key].replace(/\.+$/, "").includes("."), `hint ${key} must be one sentence`);
    }
  }
  assert.ok(manifest.name.length <= 40);
  assert.equal(lintCopy(manifest.description, 300), null);
});

test("maps recorded NFL, NBA, NHL, EPL, F1, PGA and UFC scoreboards to spec A2 LiveEvent shape", () => {
  const host = createMockHost({ settings: { broadcastDisplay: "vela_only" } });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });

  const resp = handle({ method: "GET", path: "/ether/v1/live/sports/events" });
  assert.equal(resp.status, 200);
  const body = resp.body as EventsResponse;

  // Live EPL + PGA events exist -> 15 s poll cadence
  assert.equal(body.nextPollSec, 15);
  assert.ok(body.events.length >= 12);

  // Every event obeys A2 core invariants
  for (const ev of body.events) {
    assert.equal(ev.feed, "sports");
    assert.ok(!ev.id.includes(":") && !ev.id.includes("/"), `unsafe event id ${ev.id}`);
    assert.ok(!Number.isNaN(Date.parse(ev.start)), `invalid RFC3339 start ${ev.start}`);
    assert.ok(ev.start.endsWith("Z"), `start must be normalized RFC3339: ${ev.start}`);
    assert.ok(!Number.isNaN(Date.parse(ev.updatedAt)));
    assert.equal((ev as any).spoiler, undefined, "plugin must never set spoiler");
  }

  // Live events sort before pre-game, which sort before post-game
  const firstPostIdx = body.events.findIndex((e) => e.status.state === "post");
  const lastInIdx = body.events.map((e) => e.status.state).lastIndexOf("in");
  assert.ok(lastInIdx >= 0 && firstPostIdx > lastInIdx);

  // NFL final game (IND @ HOU): scores, winner, Prime Video -> stream, matchHints
  const nflFinal = body.events.find((e) => e.id === "nfl-401873066")!;
  assert.ok(nflFinal);
  assert.equal(nflFinal.category, "football");
  assert.equal(nflFinal.status.state, "post");
  assert.equal(nflFinal.competitors?.length, 2);
  const awayNfl = nflFinal.competitors!.find((c) => !c.home)!;
  const homeNfl = nflFinal.competitors!.find((c) => c.home)!;
  assert.equal(awayNfl.abbr, "IND");
  assert.equal(homeNfl.abbr, "HOU");
  assert.equal(homeNfl.winner, true);
  assert.ok(homeNfl.score && awayNfl.score);
  assert.ok(homeNfl.entityId?.startsWith("nfl-"));
  assert.ok(homeNfl.color?.startsWith("#"));
  assert.ok(nflFinal.broadcasts?.some((b) => b.name === "Prime Video" && b.kind === "stream"));
  assert.ok(nflFinal.matchHints?.terms.includes("Larkford Jacanas"));
  assert.ok(nflFinal.matchHints?.terms.includes("Jacanas"));
  assert.ok(nflFinal.matchHints?.terms.includes("HOU"));
  assert.ok(nflFinal.matchHints?.callsigns.includes("Prime Video"));

  // NFL pre-game omits score ("0" should not render on pre-game cards) and status.detail
  const nflPre = body.events.find((e) => e.id === "nfl-401873070")!;
  assert.equal(nflPre.status.state, "pre");
  assert.equal(nflPre.status.detail, undefined, "pre-game events must leave status.detail empty");
  assert.equal(nflPre.title, undefined, "2-competitor team events must omit title");
  assert.equal(nflPre.competitors?.[0].score, undefined);
  assert.ok(nflPre.broadcasts?.some((b) => b.name === "CBS" && b.kind === "tv"));

  // EPL live match (BHA @ HUL 60')
  const eplLive = body.events.find((e) => e.id === "epl-401879234")!;
  assert.equal(eplLive.status.state, "in");
  assert.equal(eplLive.status.clock, "60'");
  assert.equal(eplLive.title, undefined, "2-competitor soccer event must omit title");
  assert.equal(eplLive.status.close, undefined, "60' 0-0 is before 80' close threshold");
  assert.ok(eplLive.matchHints?.callsigns.includes("USA Network"));
  for (const term of eplLive.matchHints?.terms || []) {
    const words = term.split(" ");
    if (words.length >= 2 && words.length % 2 === 0) {
      const half = words.length / 2;
      assert.notEqual(
        words.slice(0, half).join(" ").toLowerCase(),
        words.slice(half).join(" ").toLowerCase(),
        `doubled match term must not be emitted: ${term}`,
      );
    }
  }

  // F1 uses ranking rows + empty competitors[] + time/gap detail + constructor secondary
  const f1 = body.events.find((e) => e.id === "f1-600057449")!;
  assert.equal(f1.category, "motorsport");
  assert.deepEqual(f1.competitors, [], "ranking events must emit competitors: []");
  assert.ok(f1.ranking && f1.ranking.length === 10);
  assert.equal(f1.ranking[0].pos, 1);
  assert.equal(f1.ranking[0].name, "Orrin Cairn");
  assert.equal(f1.ranking[0].abbr, "CAI");
  assert.match(f1.ranking[0].detail || "", /^\d+:\d+:\d+\.\d+$/, "F1 P1 detail should be race time");
  assert.equal(f1.ranking[0].secondary, "Copper Finch Racing");
  assert.match(f1.ranking[1].detail || "", /^\+\d/, "F1 P2+ detail should be time gap");
  assert.ok(f1.ranking[1].secondary, "F1 P2+ secondary should carry constructor");
  for (const r of f1.ranking) {
    assert.notEqual(r.detail, "Winner", "F1 detail must never be 'Winner'");
    assert.notEqual(r.detail, "Britain", "F1 detail must never be nationality");
    assert.notEqual(r.detail, "Australia", "F1 detail must never be nationality");
  }
  assert.equal(f1.situation?.Session, "Race");

  // PGA live tournament uses ranking rows with empty competitors[], total-to-par detail, thru secondary, and tie-aware pos
  const pga = body.events.find((e) => e.league.id === "pga")!;
  assert.equal(pga.status.state, "in");
  assert.deepEqual(pga.competitors, [], "golf ranking events must emit competitors: []");
  assert.ok(pga.ranking && pga.ranking.length === 10);
  assert.equal(pga.ranking[0].pos, 1);
  assert.match(pga.ranking[0].detail || "", /^([+-]\d+|E)$/, "golf detail must be total-to-par only");
  assert.ok(!pga.ranking[0].detail?.includes("("), "golf detail must not include round scores");
  assert.match(pga.ranking[0].secondary || "", /^(thru \d+|F|CUT|WD)$/, "golf secondary must carry thru/F/CUT/WD");
  // Verify ties share identical pos (e.g. multiple players tied at 2nd all have pos === 2)
  const tiedAtSecond = pga.ranking.filter((r) => r.pos === 2);
  assert.ok(tiedAtSecond.length >= 2, `expected tied players at pos 2, got ${JSON.stringify(pga.ranking.slice(0, 6))}`);

  // UFC selects Main Event (last bout in ESPN payload)
  const ufc = body.events.find((e) => e.league.id === "ufc")!;
  assert.equal(ufc.competitors?.length, 2);
  assert.ok(ufc.competitors!.some((c) => c.name === "Harbor 57D21A5"));
  assert.ok(ufc.competitors!.some((c) => c.name === "Harbor 61D93E2" && c.winner));

  // Verify fetchMany was used with concurrency <= 6
  assert.ok(host.batchCalls.length >= 1);
  for (const call of host.batchCalls) {
    assert.ok(call.concurrency !== undefined && call.concurrency <= 6);
  }
});

test("maps recorded NFL, NBA, and EPL summaries with tables, plays, and 0..1 probabilitySeries", () => {
  const host = createMockHost();
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });

  // NFL detail
  const nflResp = handle({ method: "GET", path: "/ether/v1/live/sports/events/nfl-401873066" });
  assert.equal(nflResp.status, 200);
  const nfl = nflResp.body as LiveEventDetail;
  assert.equal(nfl.id, "nfl-401873066");
  assert.ok(nfl.tables && nfl.tables.length >= 3);
  assert.equal(nfl.tables[0].title, "Line score");
  assert.ok(nfl.tables.some((t) => t.title === "Team stats"));
  assert.ok(nfl.tables.some((t) => t.title.toLowerCase().includes("passing")));
  assert.ok(nfl.plays && nfl.plays.length > 0);
  assert.ok(nfl.probability && nfl.probability.value >= 0 && nfl.probability.value <= 1);
  assert.ok(nfl.probabilitySeries && nfl.probabilitySeries.length >= 10);
  for (let i = 0; i < nfl.probabilitySeries.length; i++) {
    const pt = nfl.probabilitySeries[i];
    assert.equal(typeof pt.t, "number", "binding Vela wire shape prefers 0..1 number for t");
    assert.ok((pt.t as number) >= 0 && (pt.t as number) <= 1);
    assert.ok(pt.value >= 0 && pt.value <= 1);
    if (i > 0) {
      assert.ok((pt.t as number) >= (nfl.probabilitySeries[i - 1].t as number));
    }
  }
  assert.equal(nfl.probabilitySeries[0].t, 0);
  assert.equal(nfl.probabilitySeries[nfl.probabilitySeries.length - 1].t, 1);

  // NBA detail (boxscore + plays + winprobability)
  const nbaResp = handle({ method: "GET", path: "/ether/v1/live/sports/events/nba-401910023" });
  assert.equal(nbaResp.status, 200);
  const nba = nbaResp.body as LiveEventDetail;
  assert.ok(nba.tables?.some((t) => t.title.toLowerCase().includes("box score")));
  assert.ok(nba.plays && nba.plays.length > 0);
  assert.ok(nba.probabilitySeries && nba.probabilitySeries.length > 0);

  // EPL live detail (keyEvents -> plays with yellow card emphasis="key")
  const eplResp = handle({ method: "GET", path: "/ether/v1/live/sports/events/epl-401879234" });
  assert.equal(eplResp.status, 200);
  const epl = eplResp.body as LiveEventDetail;
  assert.equal(epl.status.state, "in");
  assert.ok(epl.plays?.some((p) => p.emphasis === "key" && /yellow card/i.test(p.text)));

  // Accepts colon-namespaced IDs defensively
  const namespaced = handle({
    method: "GET",
    path: "/ether/v1/live/sports/events/org.ether.sports:sports:nfl-401873066",
  });
  assert.equal(namespaced.status, 200);

  // F1, PGA, and UFC build detail tables from scoreboard without calling 404 /summary
  const urlsBeforeF1 = host.urls.length;
  const f1Resp = handle({ method: "GET", path: "/ether/v1/live/sports/events/f1-600057449" });
  assert.equal(f1Resp.status, 200);
  const f1 = f1Resp.body as LiveEventDetail;
  const raceTable = f1.tables?.find((t) => t.title === "Race results");
  assert.ok(raceTable, "F1 detail should include Race results table");
  assert.deepEqual(raceTable!.columns, ["Pos", "Driver", "Constructor", "Time / Gap", "Pts"]);
  assert.equal(raceTable!.rows[0][1], "Orrin Cairn");
  assert.equal(raceTable!.rows[0][2], "Copper Finch Racing");
  assert.match(raceTable!.rows[0][3], /^\d+:\d+:\d+\.\d+$/);
  assert.equal(raceTable!.rows[0][4], "25");
  assert.ok(f1.tables?.some((t) => t.title === "Weekend sessions"));
  const f1Urls = host.urls.slice(urlsBeforeF1);
  assert.ok(f1Urls.every((u) => !u.includes("/summary")), "F1 must not call ESPN /summary (404)");

  // PGA detail table shows tie-aware Pos (T2), clean Score, Thru, and rounds
  const pgaId = (handle({ method: "GET", path: "/ether/v1/live/sports/events?league=pga" }).body as EventsResponse).events[0].id;
  const pgaDetailResp = handle({ method: "GET", path: `/ether/v1/live/sports/events/${pgaId}` });
  assert.equal(pgaDetailResp.status, 200);
  const pgaDetail = pgaDetailResp.body as LiveEventDetail;
  const lbTable = pgaDetail.tables?.find((t) => t.title === "Leaderboard");
  assert.ok(lbTable, "PGA detail should include Leaderboard table");
  assert.equal(lbTable!.columns[0], "Pos");
  assert.equal(lbTable!.columns[2], "Score");
  assert.equal(lbTable!.columns[3], "Thru");
  assert.ok(lbTable!.rows.some((r) => r[0] === "T2"), `expected T2 ties in PGA leaderboard table, got ${JSON.stringify(lbTable!.rows.slice(0, 6))}`);

  // Unknown event returns 404
  const notFound = handle({ method: "GET", path: "/ether/v1/live/sports/events/unknown-123" });
  assert.equal(notFound.status, 404);
});

test("maps teams/entities and standings (including sorting unsorted ESPN NBA standings)", () => {
  const host = createMockHost({
    settings: { leagues: ["nfl", "epl", "f1"], region: "us" },
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });

  // Entities across NFL, EPL, and F1 constructors
  const allEnt = handle({ method: "GET", path: "/ether/v1/live/sports/entities?kind=team" });
  assert.equal(allEnt.status, 200);
  const entities = (allEnt.body as EntitiesResponse).entities;
  assert.ok(entities.some((e) => e.id === "nfl-21" && e.name === "Northmill EDCC286" && e.color?.startsWith("#")));
  assert.ok(entities.some((e) => e.league === "epl" && e.abbr === "ARS"));
  assert.ok(entities.some((e) => e.league === "f1" && e.name === "Northmill 3D0E65D"));

  // Entity search query q=
  const filtered = handle({
    method: "GET",
    path: "/ether/v1/live/sports/entities",
    query: { kind: "team", q: "EDCC286" },
  });
  assert.equal((filtered.body as EntitiesResponse).entities.length, 1);
  assert.equal((filtered.body as EntitiesResponse).entities[0].abbr, "PHI");

  // Unsupported entity kind returns empty list
  const emptyKind = handle({
    method: "GET",
    path: "/ether/v1/live/sports/entities",
    query: { kind: "stadium" },
  });
  assert.deepEqual((emptyKind.body as EntitiesResponse).entities, []);

  // NBA standings fixture is intentionally unsorted (seed 15 first, seed 1 last);
  // verify the plugin sorts by playoffSeed ascending.
  const nbaSt = handle({
    method: "GET",
    path: "/ether/v1/live/sports/standings",
    query: { league: "nba" },
  });
  assert.equal(nbaSt.status, 200);
  const nbaTables = (nbaSt.body as StandingsResponse).tables;
  assert.equal(nbaTables.length, 2);
  const east = nbaTables.find((t) => t.title.includes("Eastern"))!;
  assert.equal(east.rows[0][0], "1");
  assert.equal(east.rows[0][1], "Northmill EDF03AD");
  assert.equal(east.rows[east.rows.length - 1][0], "15");
  assert.equal(east.rows[east.rows.length - 1][1], "Coppervale Redstarts");

  // EPL standings
  const eplSt = handle({
    method: "GET",
    path: "/ether/v1/live/sports/standings",
    query: { league: "epl" },
  });
  const eplTables = (eplSt.body as StandingsResponse).tables;
  assert.equal(eplTables.length, 1);
  assert.deepEqual(eplTables[0].columns, ["#", "Team", "GP", "W", "D", "L", "GF", "GA", "GD", "PTS"]);
  assert.equal(eplTables[0].rows[0][1], "Dunwick");

  // F1 standings uses compact Driver / Constructor tables
  const f1St = handle({
    method: "GET",
    path: "/ether/v1/live/sports/standings",
    query: { league: "f1" },
  });
  const f1Tables = (f1St.body as StandingsResponse).tables;
  assert.equal(f1Tables.length, 2);
  assert.deepEqual(f1Tables[0].columns, ["Pos", "Driver", "PTS"]);
  assert.deepEqual(f1Tables[1].columns, ["Pos", "Constructor", "PTS"]);
});

test("close-game heuristics match spec across football, basketball (4Q and 2H), hockey, soccer, baseball", () => {
  const mk = (a: string, b: string) => [
    { id: "t1", name: "A", abbr: "AAA", score: a },
    { id: "t2", name: "B", abbr: "BBB", score: b },
  ];

  // Football: Q4 under 5 min within 8 pts (or OT within 8)
  assert.equal(
    isCloseGame({ category: "football", state: "in", period: 4, regulationPeriods: 4, clock: "4:59", competitors: mk("24", "17") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "football", state: "in", period: 4, regulationPeriods: 4, clock: "5:00", competitors: mk("24", "21") }),
    false,
  );
  assert.equal(
    isCloseGame({ category: "football", state: "in", period: 4, regulationPeriods: 4, clock: "1:30", competitors: mk("30", "21") }),
    false,
  );
  assert.equal(
    isCloseGame({ category: "football", state: "in", period: 5, regulationPeriods: 4, clock: "8:00", competitors: mk("27", "24") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "football", state: "post", period: 4, regulationPeriods: 4, clock: "0:00", competitors: mk("24", "21") }),
    false,
  );

  // Basketball: NBA (4Q) & NCAAM (2H) within 5 pts in last 3 min, including under-1-min decimal clocks
  assert.equal(
    isCloseGame({ category: "basketball", state: "in", period: 4, regulationPeriods: 4, clock: "2:59", competitors: mk("108", "103") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "basketball", state: "in", period: 4, regulationPeriods: 4, clock: "42.8", competitors: mk("108", "106") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "basketball", state: "in", period: 4, regulationPeriods: 4, clock: "3:01", competitors: mk("108", "106") }),
    false,
  );
  assert.equal(
    isCloseGame({ category: "basketball", state: "in", period: 4, regulationPeriods: 4, clock: "1:00", competitors: mk("110", "104") }),
    false,
  );
  assert.equal(
    isCloseGame({ category: "basketball", state: "in", period: 2, regulationPeriods: 2, clock: "2:15", competitors: mk("72", "70") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "basketball", state: "in", period: 1, regulationPeriods: 2, clock: "0:45", competitors: mk("35", "34") }),
    false,
  );

  // Hockey: tied or within 1 in the 3rd period (or OT)
  assert.equal(
    isCloseGame({ category: "hockey", state: "in", period: 3, regulationPeriods: 3, clock: "18:00", competitors: mk("2", "2") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "hockey", state: "in", period: 3, regulationPeriods: 3, clock: "1:05", competitors: mk("3", "2") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "hockey", state: "in", period: 3, regulationPeriods: 3, clock: "1:05", competitors: mk("4", "2") }),
    false,
  );
  assert.equal(
    isCloseGame({ category: "hockey", state: "in", period: 2, regulationPeriods: 3, clock: "0:10", competitors: mk("2", "2") }),
    false,
  );

  // Soccer: level after 80'
  assert.equal(
    isCloseGame({ category: "soccer", state: "in", period: 2, regulationPeriods: 2, clock: "80'", competitors: mk("1", "1") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "soccer", state: "in", period: 2, regulationPeriods: 2, clock: "90'+3'", competitors: mk("0", "0") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "soccer", state: "in", period: 2, regulationPeriods: 2, clock: "79'", competitors: mk("1", "1") }),
    false,
  );
  assert.equal(
    isCloseGame({ category: "soccer", state: "in", period: 2, regulationPeriods: 2, clock: "86'", competitors: mk("2", "1") }),
    false,
  );

  // Baseball: 9th or extras within 2
  assert.equal(
    isCloseGame({ category: "baseball", state: "in", period: 9, regulationPeriods: 9, competitors: mk("4", "3") }),
    true,
  );
  assert.equal(
    isCloseGame({ category: "baseball", state: "in", period: 8, regulationPeriods: 9, competitors: mk("4", "3") }),
    false,
  );
});

test("region preference filters broadcasts and falls back cleanly when region has no match", () => {
  const geo = [
    { type: { shortName: "TV" }, media: { shortName: "CBS" }, region: "us" },
    { type: { shortName: "Subscription" }, media: { shortName: "ESPN+" }, region: "us" },
    { type: { shortName: "TV" }, media: { shortName: "TSN" }, region: "ca" },
    { type: { shortName: "TV" }, media: { shortName: "Sportsnet" }, region: "ca" },
  ];
  const ca = extractBroadcasts(geo, undefined, "ca");
  assert.deepEqual(ca.map((b) => b.name), ["TSN", "Sportsnet"]);

  const us = extractBroadcasts(geo, undefined, "us");
  assert.deepEqual(us, [
    { name: "CBS", kind: "tv", region: "us" },
    { name: "ESPN+", kind: "stream", region: "us" },
  ]);

  // No GB broadcasts listed -> falls back to all broadcasts so Live TV matcher still has callsigns
  const gb = extractBroadcasts(geo, undefined, "gb");
  assert.equal(gb.length, 4);

  const all = extractBroadcasts(geo, undefined, "all");
  assert.equal(all.length, 4);
});

test("caches live scoreboards for 15 s and non-live scoreboards for 5 min, and avoids range queries on team sports", () => {
  const host = createMockHost({
    settings: { leagues: ["nfl", "epl"], region: "us" },
    // Set well before NFL 18:00Z kickoff so NFL is idle (5 min TTL) while EPL is live (15 s TTL).
    nowMs: Date.parse("2026-11-22T15:00:00.000Z"),
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });

  // Initial fetch hits both leagues
  handle({ method: "GET", path: "/ether/v1/live/sports/events" });
  const initialCount = host.urls.length;
  assert.equal(initialCount, 2);

  // At +10s: both EPL (live 15s) and NFL (idle 5m) hit KV cache
  host.advance(10_000);
  handle({ method: "GET", path: "/ether/v1/live/sports/events" });
  assert.equal(host.urls.length, initialCount);

  // At +16s: EPL expires and refetches, while NFL stays cached!
  host.advance(6_000);
  handle({ method: "GET", path: "/ether/v1/live/sports/events" });
  assert.equal(host.urls.length, initialCount + 1);
  assert.ok(host.urls[host.urls.length - 1].includes("soccer/eng.1/scoreboard"));

  // At +301s from start: NFL expires and refetches too
  host.advance(290_000);
  handle({ method: "GET", path: "/ether/v1/live/sports/events" });
  assert.equal(host.urls.length, initialCount + 3);

  // Multi-day date window on team sport fans out single days (never sends HTTP-400 range)
  const beforeRange = host.urls.length;
  const multi = handle({
    method: "GET",
    path: "/ether/v1/live/sports/events",
    query: { league: "nfl", from: "2026-11-22", to: "2026-11-24" },
  });
  assert.equal(multi.status, 200);
  const rangeUrls = host.urls.slice(beforeRange);
  assert.equal(rangeUrls.length, 3);
  assert.ok(rangeUrls.every((u) => !u.includes("-")));

  // ids= narrows upstream fetches to only the referenced league
  const beforeIds = host.urls.length;
  host.kv.clear();
  const byId = handle({
    method: "GET",
    path: "/ether/v1/live/sports/events",
    query: { ids: "nfl-401873066" },
  });
  assert.equal(byId.status, 200);
  assert.equal((byId.body as EventsResponse).events.length, 1);
  assert.equal(host.urls.slice(beforeIds).length, 1);
  assert.ok(host.urls[beforeIds].includes("football/nfl/scoreboard"));
});

test("propagates fatal host errors, serves stale cache on transient errors, and supports custom providers", () => {
  // Fatal host errors (check_dependency / forbidden) must propagate
  const fatalHost = createMockHost({
    httpOverride: () => ({ error: { code: "check_dependency", message: "offline check" } }),
  });
  const fatalHandle = createSportsHandler({ getEther: () => fatalHost.ether, now: fatalHost.now });
  assert.throws(
    () => fatalHandle({ method: "GET", path: "/ether/v1/live/sports/events" }),
    (err: any) => err?.code === "check_dependency",
  );

  // Stale cache served when upstream transiently returns 503
  let failUpstream = false;
  const resilientHost = createMockHost({
    settings: { leagues: ["epl"], region: "us" },
    httpOverride: () => (failUpstream ? { status: 503, headers: {}, body: "unavailable" } : null),
  });
  const resilientHandle = createSportsHandler({
    getEther: () => resilientHost.ether,
    now: resilientHost.now,
  });
  const warm = resilientHandle({ method: "GET", path: "/ether/v1/live/sports/events" });
  assert.equal((warm.body as EventsResponse).events.length, 3);
  failUpstream = true;
  resilientHost.advance(20_000); // expire 15s live cache
  const fallback = resilientHandle({ method: "GET", path: "/ether/v1/live/sports/events" });
  assert.equal(fallback.status, 200);
  assert.equal((fallback.body as EventsResponse).events.length, 3);

  // Configure validation & test & custom provider injection
  const customProvider: SportsProvider = {
    id: "custom",
    name: "Custom",
    getEvents: () => ({ events: [], nextPollSec: 300 }),
    getEventDetail: () => null,
    getEntities: () => [],
    getStandings: () => [],
    healthCheck: () => ({ ok: true, detail: "Custom OK" }),
  };
  const customHandle = createSportsHandler({
    provider: customProvider,
    getEther: () => resilientHost.ether,
    now: resilientHost.now,
  });
  const health = customHandle({ method: "GET", path: "/ether/health" });
  assert.equal((health.body as any).provider, "custom");

  const testOk = customHandle({ method: "POST", path: "/ether/test" });
  assert.equal(testOk.status, 200);
  assert.equal((testOk.body as any).ok, true);

  const badCfg = customHandle({
    method: "POST",
    path: "/ether/configure",
    body: { leagues: [], region: "mars" },
  });
  assert.equal(badCfg.status, 400);
  assert.ok((badCfg.body as any).error.fields["/leagues"]);
  assert.ok((badCfg.body as any).error.fields["/region"]);

  const goodCfg = customHandle({
    method: "POST",
    path: "/ether/configure",
    body: { leagues: ["nfl", "epl", "f1"], region: "ca", broadcastDisplay: "vela_only" },
  });
  assert.equal(goodCfg.status, 200);
  assert.deepEqual((goodCfg.body as any).settings, {
    leagues: ["nfl", "epl", "f1"],
    region: "ca",
    broadcastDisplay: "vela_only",
  });
});

test("maps live in-progress NFL situation, probability, status.close and ranks close games first", () => {
  // Derive an in-progress Q4 close game from the recorded NFL scoreboard fixture.
  const nflRaw = JSON.parse(FIXTURES["football/nfl/scoreboard"]);
  const liveEv = structuredClone(nflRaw.events.find((e: any) => e.id === "401873076"));
  liveEv.status = {
    clock: 134,
    displayClock: "2:14",
    period: 4,
    type: {
      name: "STATUS_IN_PROGRESS",
      state: "in",
      completed: false,
      description: "In Progress",
      detail: "2:14 - 4th",
      shortDetail: "2:14 - 4th",
    },
  };
  const comp = liveEv.competitions[0];
  comp.status = liveEv.status;
  const home = comp.competitors.find((c: any) => c.homeAway === "home");
  const away = comp.competitors.find((c: any) => c.homeAway === "away");
  home.score = "24";
  away.score = "21";
  comp.situation = {
    shortDownDistanceText: "3rd & 6",
    possessionText: "PIT 18",
    possession: home.id,
    isRedZone: true,
    lastPlay: {
      text: "J. Hurts pass to A. Brown for 14 yds",
      probability: { homeWinPercentage: 0.72 },
    },
  };
  nflRaw.events = [liveEv];

  const host = createMockHost({
    settings: { leagues: ["epl", "nfl"], region: "us", broadcastDisplay: "vela_only" },
    httpOverride: (req) =>
      req.url.includes("football/nfl/scoreboard")
        ? { status: 200, headers: {}, body: JSON.stringify(nflRaw) }
        : null,
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });

  const resp = handle({ method: "GET", path: "/ether/v1/live/sports/events" });
  assert.equal(resp.status, 200);
  const { events, nextPollSec } = resp.body as EventsResponse;
  assert.equal(nextPollSec, 15);
  // Close NFL game must bubble ahead of non-close live EPL game!
  assert.equal(events[0].id, "nfl-401873076");
  assert.equal(events[0].status.state, "in");
  assert.equal(events[0].status.detail, "Q4 · 2:14");
  assert.equal(events[0].status.period, 4);
  assert.equal(events[0].status.clock, "2:14");
  assert.equal(events[0].status.close, true);
  assert.deepEqual(events[0].situation, {
    Down: "3rd & 6",
    "Ball on": "PIT 18",
    Possession: "PHI",
    Zone: "Red Zone",
    Clock: "Q4 · 2:14",
  });
  assert.deepEqual(events[0].probability, {
    label: "PHI win",
    value: 0.72,
    competitorId: `nfl-${home.id}`,
  });
});

test("uses proper short league abbreviations, dedupes identical location/name match terms, and maps live NBA/NHL situation + ids entity filter", () => {
  const byId = new Map(DEFAULT_LEAGUES.map((l) => [l.id, l]));
  assert.equal(byId.get("laliga")?.abbr, "La Liga");
  assert.equal(byId.get("bundesliga")?.abbr, "Bundesliga");
  assert.equal(byId.get("seriea")?.abbr, "Serie A");
  assert.equal(byId.get("ligue1")?.abbr, "Ligue 1");
  assert.equal(byId.get("epl")?.abbr, "EPL");
  assert.equal(byId.get("ucl")?.abbr, "UCL");

  // NBA live situation (bonus + timeouts + clock) and NHL live situation (power play + clock)
  const nbaRaw = JSON.parse(FIXTURES["basketball/nba/scoreboard"]);
  const nbaLive = structuredClone(nbaRaw.events[0]);
  nbaLive.status = {
    clock: 252,
    displayClock: "4:12",
    period: 3,
    type: { name: "STATUS_IN_PROGRESS", state: "in", detail: "4:12 - 3rd" },
  };
  nbaLive.competitions[0].status = nbaLive.status;
  nbaLive.competitions[0].situation = {
    homeBonus: true,
    awayTimeouts: 4,
    homeTimeouts: 5,
    probability: { homeWinPercentage: 0.64 },
  };
  nbaRaw.events = [nbaLive];

  const nhlRaw = JSON.parse(FIXTURES["hockey/nhl/scoreboard"]);
  const nhlLive = structuredClone(nhlRaw.events[0]);
  nhlLive.status = {
    clock: 665,
    displayClock: "11:05",
    period: 2,
    type: { name: "STATUS_IN_PROGRESS", state: "in", detail: "11:05 - 2nd" },
  };
  nhlLive.competitions[0].status = nhlLive.status;
  nhlLive.competitions[0].situation = {
    awayPowerPlay: true,
  };
  nhlRaw.events = [nhlLive];

  const host = createMockHost({
    settings: { leagues: ["nba", "nhl", "nfl", "epl"], region: "us" },
    httpOverride: (req) => {
      if (req.url.includes("basketball/nba/scoreboard")) {
        return { status: 200, headers: {}, body: JSON.stringify(nbaRaw) };
      }
      if (req.url.includes("hockey/nhl/scoreboard")) {
        return { status: 200, headers: {}, body: JSON.stringify(nhlRaw) };
      }
      return null;
    },
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });

  const resp = handle({ method: "GET", path: "/ether/v1/live/sports/events?league=nba,nhl" });
  assert.equal(resp.status, 200);
  const evs = (resp.body as EventsResponse).events;
  const nbaEv = evs.find((e) => e.league.id === "nba")!;
  const nhlEv = evs.find((e) => e.league.id === "nhl")!;
  assert.ok(nbaEv.situation?.Bonus);
  assert.ok(nbaEv.situation?.Timeouts?.includes("4"));
  assert.equal(nbaEv.situation?.Clock, "Q3 · 4:12");
  assert.equal(nbaEv.probability?.value, 0.64);
  assert.ok(nhlEv.situation?.["Power play"]);
  assert.equal(nhlEv.situation?.Clock, "2nd · 11:05");

  // Entities ?ids= fetches only referenced leagues and returns matching IDs
  const urlsBefore = host.urls.length;
  const byIds = handle({
    method: "GET",
    path: "/ether/v1/live/sports/entities",
    query: { kind: "team", ids: "nfl-21,epl-359" },
  });
  assert.equal(byIds.status, 200);
  const entList = (byIds.body as EntitiesResponse).entities;
  assert.deepEqual(
    entList.map((e) => e.id).sort(),
    ["epl-359", "nfl-21"],
  );
  const fetched = host.urls.slice(urlsBefore);
  assert.equal(fetched.length, 2, "ids= query should fetch only referenced leagues");

  // Abbreviated ESPN broadcast names expand to both abbreviated and full channel names in matchHints.callsigns.
  const abbrevHints = buildMatchHints([], undefined, undefined, [
    { name: "USA Net", kind: "tv" },
    { name: "Tele", kind: "tv" },
    { name: "Golf Chnl", kind: "tv" },
    { name: "beIN Sports", kind: "tv" },
    { name: "FS1", kind: "tv" },
  ]);
  for (const want of [
    "USA Net",
    "USA Network",
    "Tele",
    "Telemundo",
    "Golf Chnl",
    "Golf Channel",
    "beIN Sports",
    "FS1",
    "FOX Sports 1",
  ]) {
    assert.ok(
      abbrevHints.callsigns.includes(want),
      `expected callsigns to include ${want}, got ${JSON.stringify(abbrevHints.callsigns)}`,
    );
  }
});

test("boxing cards use the normal feed and detail routes, with watch hints and results", () => {
  const now = Date.parse("2026-12-11T19:00:00Z");
  const network = new Map([
    ["www.espn.com", loadFixture("boxing-schedule.json")],
    ["www.sync2cal.com", loadFixture("boxing-calendar.html")],
    ["openboxing.org", loadFixture("boxing-results.json")],
  ]);
  let upstreamAvailable = true;
  const host = createMockHost({
    settings: { leagues: ["boxing"], region: "us", broadcastDisplay: "vela_only" },
    nowMs: now,
    httpOverride(req) {
      const body = network.get(new URL(req.url).host);
      if (!body) return null;
      return { status: upstreamAvailable ? 200 : 503, headers: {}, body };
    },
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const path = "/ether/v1/live/sports/events";
  const list = () => {
    const reply = handle({ method: "GET", path, query: { league: "boxing" } });
    assert.equal(reply.status, 200);
    return (reply.body as EventsResponse).events;
  };
  const detail = (id: string) => {
    const reply = handle({ method: "GET", path: `${path}/${id}` });
    assert.equal(reply.status, 200);
    return reply.body as LiveEventDetail;
  };
  const events = list();
  const bivol = events.find((event) => event.title === "Arlen Venn vs. Colm Thistle")!;
  assert.equal(bivol.status.state, "pre");
  assert.equal(bivol.start, "2026-12-12T19:30:00.000Z");
  assert.match(bivol.venue!, /Tarnwick Arena/);
  assert.deepEqual(bivol.competitors.map((fighter) => fighter.name), ["Arlen Venn", "Colm Thistle"]);
  assert.equal(bivol.broadcasts?.[0].kind, "stream");
  assert.ok(bivol.matchHints?.callsigns.includes("DAZN"));
  assert.ok(bivol.matchHints?.terms.includes("Ari Northbank vs. Soren Ashmere"));
  assert.equal("tables" in bivol, false);
  const card = detail(bivol.id).tables?.[0];
  assert.equal(card?.title, "Fight card");
  assert.equal(card?.rows.length, 7);
  assert.match(card!.rows[0][2], /WBA, IBF and WBO/);
  assert.deepEqual(card!.rows[0].slice(3), ["12", "—"]);
  assert.deepEqual(card!.rows[2].slice(1, 4), ["middleweights", "—", "10"]);
  assert.ok(events.some((event) => event.status.detail === "2027-01-11 · Time TBD"));

  const result = events.find((event) => event.title === "Davin Ashwell vs. Harbor 6D5F214")!;
  assert.equal(result.status.state, "post");
  assert.equal(result.competitors[0].winner, true);
  assert.equal(detail(result.id).tables?.[0].rows[0][4], "Davin Ashwell won · TKO · Round 3");
  assert.equal(host.urls.length, 3, "listing and detail share the source caches");

  upstreamAvailable = false;
  host.setNow(Date.parse("2026-12-12T20:00:00Z"));
  assert.equal(list().find((event) => event.id === bivol.id)?.status.state, "in");
  host.setNow(Date.parse("2026-12-13T00:00:00Z"));
  assert.equal(detail(bivol.id).status.detail, "Results pending");
});

test("broadcast display preserves local kickoff and keeps post-game status clean", () => {
  const nflRaw = JSON.parse(FIXTURES["football/nfl/scoreboard"]);
  const liveEv = JSON.parse(JSON.stringify(nflRaw.events.find((e: any) => e.id === "401873070")));
  liveEv.id = "999000111";
  liveEv.status = {
    clock: 134,
    displayClock: "2:14",
    period: 4,
    type: { name: "STATUS_IN_PROGRESS", state: "in", detail: "2:14 - 4th", shortDetail: "2:14 - 4th" },
  };
  liveEv.competitions[0].status = liveEv.status;
  liveEv.competitions[0].geoBroadcasts = [
    { type: { shortName: "TV" }, media: { shortName: "FOX" }, region: "us" },
    { type: { shortName: "Radio" }, media: { shortName: "SIRIUS" }, region: "us" },
  ];
  liveEv.competitions[0].broadcasts = [{ names: ["FOX"] }];
  nflRaw.events = [...nflRaw.events, liveEv];

  const makeHandler = (broadcastDisplay?: string) => {
    const host = createMockHost({
      settings: { leagues: ["nfl"], region: "us", ...(broadcastDisplay ? { broadcastDisplay } : {}) },
      httpOverride: (req) =>
        req.url.includes("football/nfl/scoreboard")
          ? { status: 200, headers: {}, body: JSON.stringify(nflRaw) }
          : null,
    });
    return createSportsHandler({ getEther: () => host.ether, now: host.now });
  };

  // Default ("vela_only"): keeps status.detail clean for minimal Vela cards/scorebugs.
  const defaultEvents = (makeHandler()({ method: "GET", path: "/ether/v1/live/sports/events" }).body as EventsResponse).events;
  assert.equal(defaultEvents.find((e) => e.id === "nfl-999000111")?.status.detail, "Q4 · 2:14");
  assert.equal(defaultEvents.find((e) => e.id === "nfl-401873070")?.status.detail, undefined);

  // The screen displays upcoming networks separately from the local start.
  const statusEvents = (makeHandler("status")({ method: "GET", path: "/ether/v1/live/sports/events" }).body as EventsResponse).events;
  assert.equal(statusEvents.find((e) => e.id === "nfl-999000111")?.status.detail, "Q4 · 2:14");
  const scheduled = statusEvents.find((e) => e.id === "nfl-401873070")!;
  assert.equal(scheduled.status.detail, undefined);
  assert.ok(scheduled.broadcasts?.length);
  const displayRoute = "/ether/v1/screens/sports/sources/display-options";
  assert.deepEqual(makeHandler("status")({ method: "POST", path: displayRoute }).body, { value: { liveBroadcasts: true, scheduledBroadcasts: true } });
  assert.deepEqual(makeHandler("live_only")({ method: "POST", path: displayRoute }).body, { value: { liveBroadcasts: true, scheduledBroadcasts: false } });
  assert.deepEqual(makeHandler()({ method: "POST", path: displayRoute }).body, { value: { liveBroadcasts: false, scheduledBroadcasts: false } });
  assert.doesNotMatch(statusEvents.find((e) => e.id === "nfl-401873066")?.status.detail || "", /Prime Video/);

  // "live_only" changes placement on the page, never the clock or local kickoff.
  const liveOnlyEvents = (makeHandler("live_only")({ method: "GET", path: "/ether/v1/live/sports/events" }).body as EventsResponse).events;
  assert.equal(liveOnlyEvents.find((e) => e.id === "nfl-999000111")?.status.detail, "Q4 · 2:14");
  assert.equal(liveOnlyEvents.find((e) => e.id === "nfl-401873070")?.status.detail, undefined);
});

test("extractBroadcasts prioritizes primary TV networks over stream/secondary-language feeds and dedupes aliases", () => {
  const geo = [
    { type: { shortName: "Subscription" }, media: { shortName: "Universo" }, region: "us" },
    { type: { shortName: "TV" }, media: { shortName: "FOX Deportes" }, region: "us" },
    { type: { shortName: "TV" }, media: { shortName: "USA Network" }, region: "us" },
    { type: { shortName: "TV" }, media: { shortName: "FOX" }, region: "us" },
  ];
  const raw = [{ names: ["USA", "Universo"] }];
  const us = extractBroadcasts(geo, raw, "us");
  assert.deepEqual(
    us.map((b) => `${b.name}:${b.kind}`),
    ["USA Network:tv", "FOX:tv", "FOX Deportes:tv", "Universo:stream"],
  );
});

test("standings ignore a saved preview preference and still honour explicit choices", () => {
  const settings = { leagues: ["boxing", "nfl", "nba", "epl"], region: "us", broadcastDisplay: "status" };
  const host = createMockHost({ settings: { ...settings, standingsDefaultLeague: "nba" } });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const read = (league?: string) => handle({ path: "/ether/v1/live/sports/standings", query: league ? { league } : {} });
  assert.ok((read().body as StandingsResponse).tables.length);
  assert.ok((read("epl").body as StandingsResponse).tables.length);
  assert.equal(host.urls.length, 2);
  assert.match(host.urls[0]!, /football\/nfl\/standings/);
  assert.match(host.urls[1]!, /soccer\/eng.1\/standings/);
  const saved = handle({ method: "POST", path: "/ether/configure", body: { ...settings, standingsDefaultLeague: "nba" } });
  assert.equal(saved.status, 200);
  assert.deepEqual((saved.body as any).settings, settings);
});

test("standings offer the league picker without an opening preference in either language", () => {
  const contents = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
  const schema = JSON.parse(contents("settings.schema.json"));
  assert.deepEqual(schema.fields.map((field: any) => field.key), ["leagues", "region", "broadcastDisplay"]);
  for (const lang of ["en", "fr"]) assert.doesNotMatch(contents("i18n/" + lang + ".json"), /standings_default/);
  for (const path of ["README.md", "CHANGELOG.md"]) {
    const text = contents(path).split("## 2.1.0")[0];
    assert.doesNotMatch(text, /default standings league|standings.*open.*default|standing[s]?DefaultLeague/i);
    assert.match(text, /Kakasanti/);
  }
});

test("a failed slate does not overwrite a fresh result from another date", () => {
  const nflRaw = loadJSON("./fixtures/scoreboard-nfl.json") as { events: any[] };
  const ev = structuredClone(nflRaw.events[0]);
  ev.date = "2026-11-22T13:30Z";
  ev.competitions[0].date = ev.date;
  ev.competitions[0].startDate = ev.date;

  let run = 0;
  const host = createMockHost({
    nowMs: Date.parse("2026-11-22T15:00Z"),
    settings: { leagues: ["nfl"], region: "us" },
    httpOverride: (req) => {
      if (!req.url.includes("football/nfl/scoreboard")) return null;
      if (run === 1 && req.url.includes("dates=20261123")) {
        return { status: 503, headers: {}, body: "" };
      }
      const next = structuredClone(ev);
      const state = run === 0 ? "in" : "post";
      next.status = { type: { id: state === "in" ? "2" : "3", name: state, state, completed: state === "post", shortDetail: state === "in" ? "Live" : "Final" } };
      next.competitions[0].status = next.status;
      return { status: 200, headers: {}, body: JSON.stringify({ ...nflRaw, events: [next] }) };
    },
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });

  // Run 0 populates several individual date slates with state="in".
  const first = handle({ method: "GET", path: "/ether/v1/live/sports/events", query: { league: "nfl", from: "2026-11-21T08:00:00Z", to: "2026-11-23T00:00:00Z" } });
  assert.equal((first.body as EventsResponse).events[0].status.state, "in");

  // Run 1: one date fails with 503; its stale "in" copy must not overwrite fresh "post".
  run = 1;
  host.advance(20_000);
  const second = handle({ method: "GET", path: "/ether/v1/live/sports/events", query: { league: "nfl", from: "2026-11-21T08:00:00Z", to: "2026-11-23T00:00:00Z" } });
  assert.equal((second.body as EventsResponse).events[0].status.state, "post");
});

test("non-current F1 event detail resolves from cached detail and a saved date hint after TTL expiry", () => {
  const f1Raw = loadJSON("./fixtures/scoreboard-f1.json") as { events: any[] };
  const target = structuredClone(f1Raw.events[0]);
  target.id = "999000111";
  target.date = "2026-06-14T14:00:00Z";
  target.endDate = "2026-06-14T16:00:00Z";
  for (const comp of target.competitions || []) {
    comp.date = target.date;
    comp.startDate = target.date;
  }

  const host = createMockHost({
    nowMs: Date.parse("2026-06-14T12:00:00Z"),
    settings: { leagues: ["f1"], region: "us" },
    httpOverride: (req) => {
      if (!req.url.includes("racing/leaderboard")) return null;
      if (req.url.includes("dates=")) {
        return { status: 200, headers: {}, body: JSON.stringify({ ...f1Raw, events: [target] }) };
      }
      // Current scoreboard does NOT contain this non-current race.
      return { status: 200, headers: {}, body: JSON.stringify({ ...f1Raw, events: [] }) };
    },
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });

  const list = handle({ method: "GET", path: "/ether/v1/live/sports/events", query: { league: "f1", from: "2026-06-14", to: "2026-06-15" } });
  const evId = (list.body as EventsResponse).events.find((e) => e.id.endsWith("999000111"))?.id;
  assert.ok(evId, "expected dated F1 event in list");

  // Cached detail hit
  const detailCached = handle({ method: "GET", path: `/ether/v1/live/sports/events/${evId}` });
  assert.equal(detailCached.status, 200);
  assert.equal((detailCached.body as LiveEventDetail).id, evId);

  // Expire detail cache TTL, keep the date index; must refetch dated scoreboard and resolve.
  host.kv.delete("ev:f1:999000111:us");
  const detailRefetched = handle({ method: "GET", path: `/ether/v1/live/sports/events/${evId}` });
  assert.equal(detailRefetched.status, 200);
  assert.equal((detailRefetched.body as LiveEventDetail).id, evId);
});

test("boxing calendar entry without end time enters live state then results pending after 6h", () => {
  const calendarObj = JSON.parse(
    loadFixture("boxing-calendar.html").replace(/^<script[^>]*>\s*/i, "").replace(/\s*<\/script>\s*$/i, ""),
  );
  delete calendarObj["@graph"][0].endDate;
  const calendarNoEnd = `<script type="application/ld+json">${JSON.stringify(calendarObj)}</script>`;
  const schedule = loadFixture("boxing-schedule.json");

  const makeBoxingHandler = (nowIso: string, broadcastDisplay = "vela_only") => {
    const host = createMockHost({
      nowMs: Date.parse(nowIso),
      settings: { leagues: ["boxing"], region: "us", broadcastDisplay },
      httpOverride: (req) => {
        if (req.url.includes("www.sync2cal.com")) return { status: 200, headers: {}, body: calendarNoEnd };
        if (req.url.includes("www.espn.com")) return { status: 200, headers: {}, body: schedule };
        if (req.url.includes("openboxing.org")) return { status: 200, headers: {}, body: "[]" };
        return null;
      },
    });
    return createSportsHandler({ getEther: () => host.ether, now: host.now });
  };

  // Fury vs Joshua startDate is 2026-12-12T01:30:00Z with no endDate (6h fallback -> 07:30Z).
  const during = makeBoxingHandler("2026-12-12T02:30:00Z")({
    method: "GET",
    path: "/ether/v1/live/sports/events",
    query: { league: "boxing", from: "2026-12-11", to: "2026-12-13" },
  });
  const liveEv = (during.body as EventsResponse).events.find((e) => e.title.includes("Tobin Fell"));
  assert.ok(liveEv, "expected Tobin Fell card during broadcast");
  assert.equal(liveEv.status.state, "in");
  assert.equal(liveEv.status.detail, "Scheduled broadcast");

  for (const mode of ["live_only", "status"]) {
    const { body } = makeBoxingHandler("2026-12-12T02:30:00Z", mode)({
      path: "/ether/v1/live/sports/events",
      query: { league: "boxing", from: "2026-12-11", to: "2026-12-13" },
    });
    const other = (body as EventsResponse).events.find(e => e.id === liveEv.id)!;
    assert.equal(other.status.detail, liveEv.status.detail);
    assert.deepEqual(other.broadcasts, liveEv.broadcasts);
  }

  const after = makeBoxingHandler("2026-12-12T08:00:00Z")({
    method: "GET",
    path: "/ether/v1/live/sports/events",
    query: { league: "boxing", from: "2026-12-11", to: "2026-12-13" },
  });
  const postEv = (after.body as EventsResponse).events.find((e) => e.title.includes("Tobin Fell"));
  assert.ok(postEv, "expected Tobin Fell card after broadcast");
  assert.equal(postEv.status.state, "post");
  assert.equal(postEv.status.detail, "Results pending");
});


test("a dated NBA game survives unavailable and unusable summaries", async (t) => {
  const nba = JSON.parse(FIXTURES["basketball/nba/scoreboard"]);
  const game = structuredClone(nba.events[0]);
  const date = "2026-11-21";
  game.date = `${date}T22:00:00Z`;
  game.competitions[0].date = game.date;
  game.competitions[0].startDate = game.date;
  for (const [label, status, body] of [
    ["missing", 404, ""],
    ["empty", 200, "{}"],
    ["malformed", 200, "{"],
    ["missing competitors", 200, '{"header":{"competitions":[{}]}}'],
  ] as const) {
    await t.test(label, () => {
      const host = createMockHost({
        settings: { leagues: ["nba"], region: "us" },
        httpOverride: ({ url }) => {
          if (url.includes("/summary")) return { status, headers: {}, body };
          const dates = new URL(url).searchParams.get("dates");
          return { status: 200, headers: {}, body: JSON.stringify({ ...nba, events: dates === "20261121" ? [game] : [] }) };
        },
      });
      const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
      const feed = { path: "/ether/v1/live/sports/events", query: { league: "nba", from: date, to: `${date}T23:59:59Z` } };
      const id = `nba-${game.id}`;
      assert.ok((handle(feed).body as EventsResponse).events.some((event) => event.id === id));
      // A warm slate from before the upgrade can rebuild the date hint.
      host.kv.delete("scoreboard-dates:nba");
      const listRequests = host.urls.length;
      assert.ok((handle(feed).body as EventsResponse).events.some((event) => event.id === id));
      assert.equal(host.urls.length, listRequests);

      // An expired pregame detail must not win over the known dated slate.
      host.kv.set(`ev:nba:${game.id}:us`, JSON.stringify({
        storedAt: host.now() - 600_000,
        ttlMs: 15_000,
        value: { id, status: { state: "pre", detail: "Old score" } },
      }));
      const detail = handle({ path: `/ether/v1/live/sports/events/${id}` });
      assert.equal(detail.status, 200);
      assert.equal((detail.body as LiveEventDetail).id, id);
      assert.notEqual((detail.body as LiveEventDetail).status.detail, "Old score");
      assert.equal((detail.body as LiveEventDetail).start, new Date(game.date).toISOString());
      assert.equal(host.urls.length - listRequests, 2);
      assert.match(host.urls.at(-1)!, /dates=20261121/);
      assert.equal(handle({ path: `/ether/v1/live/sports/events/${id}` }).status, 200);
      assert.equal(host.urls.length - listRequests, 2, "a recovered game should be cached");
    });
  }
});

test("standings picker is derived from configured leagues even when the opening table is empty", () => {
  const host = createMockHost({
    settings: { leagues: ["nfl", "boxing", "nba", "ufc"] },
    httpOverride: ({ url }) => url.includes("/standings")
      ? { status: 200, headers: {}, body: '{"children":[]}' }
      : null,
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
  assert.deepEqual(handle({ path: "/ether/v1/live/sports/standings" }).body, { tables: [] });
  const requests = host.urls.length;
  const { body } = handle({ method: "POST", path: "/ether/v1/screens/sports/sources/standings-picker" });
  assert.deepEqual((body as any).value.leagues.map(({ id }: { id: string }) => id), ["nfl", "nba"]);
  assert.equal((body as any).value.opening, undefined);
  assert.equal(host.urls.length, requests, "opening the picker does not fetch games or tables");
});

test("malformed ESPN responses do not overwrite cached scores, teams or standings", () => {
  let broken = false;
  const host = createMockHost({
    settings: { leagues: ["nfl"] },
    httpOverride: () => broken ? { status: 200, headers: {}, body: "{}" } : null,
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const cases = [
    { req: { path: "/ether/v1/live/sports/events" }, field: "events", key: "sb:nfl:current:us" },
    { req: { path: "/ether/v1/live/sports/entities", query: { kind: "team" } }, field: "entities", key: "teams:nfl" },
    { req: { path: "/ether/v1/live/sports/standings" }, field: "tables", key: "standings:nfl" },
  ];
  for (const c of cases) assert.ok((handle(c.req).body as any)[c.field].length);
  const cached = new Map(host.kv);
  broken = true;
  host.advance(25 * 3_600_000);
  for (const c of cases) {
    assert.ok((handle(c.req).body as any)[c.field].length, c.field);
    assert.equal(host.kv.get(c.key), cached.get(c.key));
    host.kv.delete(c.key);
    assert.equal(handle(c.req).status, 502, c.field);
  }
  assert.equal(handle({ path: "/ether/test", method: "POST" }).status, 502);
});

const DAY = 86_400_000;

function nbaSlate(day: string, count: number) {
  const fixture = JSON.parse(FIXTURES["basketball/nba/scoreboard"]);
  const date = `${day}T20:00:00Z`;
  const events = Array.from({ length: count }, (_, i) => {
    const event = structuredClone(fixture.events[0]);
    event.id = `${day.replaceAll("-", "")}${String(i).padStart(3, "0")}`;
    event.date = date;
    event.competitions[0].date = date;
    event.competitions[0].startDate = date;
    return event;
  });
  return { ...fixture, events };
}

test("a full dated slate and all-league week have bounded cache keys and warm reads", (t) => {
  const from = "2026-11-21T00:00:00Z";
  for (const { week, to } of [
    { week: false, to: "2026-11-21T23:59:59Z" },
    { week: true, to: "2026-11-27T00:00:00Z" },
  ]) {
    const host = createMockHost({
      nowMs: Date.parse("2026-12-01T12:00:00Z"),
      settings: { leagues: week ? DEFAULT_LEAGUES.map((league) => league.id) : ["nba"] },
      httpOverride: ({ url }) => {
        if (url.includes("/basketball/nba/scoreboard")) {
          const date = new URL(url).searchParams.get("dates")!;
          const day = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
          return { status: 200, headers: {}, body: JSON.stringify(nbaSlate(day, 300)) };
        }
        if (url.includes("www.espn.com/core/boxing")) {
          return { status: 200, headers: {}, body: loadFixture("boxing-schedule.json") };
        }
        if (url.includes("www.sync2cal.com")) {
          return { status: 200, headers: {}, body: loadFixture("boxing-calendar.html") };
        }
        if (url.includes("openboxing.org")) {
          return { status: 200, headers: {}, body: loadFixture("boxing-results.json") };
        }
        if (url.includes("/scoreboard") || url.includes("/leaderboard")) {
          const date = new URL(url).searchParams.get("dates") ?? "";
          const day = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
          const slate = week && /^\d{8}$/.test(date) ? nbaSlate(day, 10) : { events: [] };
          return { status: 200, headers: {}, body: JSON.stringify(slate) };
        }
        return null;
      },
    });
    const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
    const request = { path: "/ether/v1/live/sports/events", query: { from, to } };
    const cold = handle(request);
    assert.equal(cold.status, 200);
    assert.ok((cold.body as EventsResponse).events.length >= 300);
    const hints = [...host.kv.keys()].filter((key) => key.startsWith("scoreboard-dates:"));
    assert.ok(hints.includes("scoreboard-dates:nba"));
    if (week) assert.ok(hints.length >= 14 && hints.length <= DEFAULT_LEAGUES.length);
    else assert.equal(hints.length, 1);
    assert.ok(host.kv.size <= (week ? 125 : 2), `unexpected key count ${host.kv.size}`);
    const before = { ...host.counts };
    const requests = host.urls.length;
    assert.equal(handle(request).status, 200);
    assert.equal(host.urls.length, requests);
    assert.equal(host.counts.writes, before.writes);
    assert.ok(host.counts.reads - before.reads <= (week ? 125 : 2));
    t.diagnostic(`${week ? "all-league week" : "300-game slate"}: ${host.kv.size} keys, ${host.counts.reads - before.reads} warm reads, zero warm writes`);
  }
});

test("Today reuses a live game from a previously loaded prior slate without another request", () => {
  const prior = nbaSlate("2026-12-25", 1);
  const live = prior.events[0];
  live.date = "2026-12-26T03:30:00.000Z";
  live.competitions[0].date = live.date;
  live.competitions[0].startDate = live.date;
  live.status = { clock: 120, period: 3, displayClock: "2:00", type: { state: "in", shortDetail: "3rd · 2:00" } };
  live.competitions[0].status = live.status;
  const host = createMockHost({
    settings: { leagues: ["nba"] },
    nowMs: Date.parse("2026-12-26T05:30:00Z"),
    httpOverride: ({ url }) => url.includes("/scoreboard") ? {
      status: 200,
      headers: {},
      body: JSON.stringify(url.includes("dates=20261225") ? prior : nbaSlate("2026-12-26", 1)),
    } : null,
  });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const path = "/ether/v1/live/sports/events";
  handle({ path, query: { from: "2026-12-25T05:00Z", to: "2026-12-26T05:00Z" } });
  const before = host.urls.length;
  const today = { path, query: { from: "2026-12-26T05:00Z", to: "2026-12-27T05:00Z" } };
  const result = handle(today).body as EventsResponse;
  assert.ok(result.events.some((event) => event.id === `nba-${live.id}`));
  assert.equal(host.urls.length - before, 1);
  assert.match(host.urls.at(-1)!, /dates=20261226/);
  host.advance(20_000);
  assert.ok((handle(today).body as EventsResponse).events.some((event) => event.id === `nba-${live.id}`));
  assert.equal(host.urls.length - before, 2);
  assert.match(host.urls.at(-1)!, /dates=20261225/);
  live.status.type.state = "post";
  host.advance(20_000);
  assert.ok(!(handle(today).body as EventsResponse).events.some((event) => event.id === `nba-${live.id}`));
});

test("a full existing KV store recovers before saving the next scoreboard", () => {
  const host = createMockHost({
    settings: { leagues: ["nba"], region: "ca" },
    maxKeys: 10000,
  });
  const expired = JSON.stringify({ storedAt: host.now() - 30 * DAY, ttlMs: 300_000, value: [] });
  for (let i = 0; i < 9997; i++) host.kv.set(`ev:nba:${i}:ca`, expired);
  host.kv.set("favorite:fixture-team", "chosen");
  host.kv.set("settings:region", "ca");
  host.kv.set("ev:nba:recent:ca", JSON.stringify({ storedAt: host.now(), ttlMs: 300_000, value: {} }));
  assert.equal(host.kv.size, 10000);

  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const query = { from: "2026-11-21T00:00Z", to: "2026-11-21T23:59Z" };
  assert.equal(handle({ path: "/ether/v1/live/sports/events", query }).status, 200);
  assert.ok(host.kv.has("sb:nba:20261121:ca"));
  assert.ok(host.kv.has("scoreboard-dates:nba"));
  assert.ok(host.counts.deletes > 0 && host.counts.deletes <= 32);
  assert.equal(host.kv.get("favorite:fixture-team"), "chosen");
  assert.equal(host.kv.get("settings:region"), "ca");
  assert.equal(host.ether.settings.get().region, "ca");
  assert.ok(host.kv.has("ev:nba:recent:ca"));
  const requests = host.urls.length;
  handle({ path: "/ether/v1/live/sports/events", query });
  assert.equal(host.urls.length, requests);
  assert.equal(host.counts.scans, 1);
});

test("old scoreboard and detail keys level off across 180 days", (t) => {
  const host = createMockHost({ maxKeys: 10000 });
  const sweep = new CacheSweep();
  const leagueIds = ["nfl", "nba", "nhl", "mlb", "mls", "epl", "laliga", "bundesliga", "seriea", "ligue1", "ucl", "ncaaf", "ncaam", "wnba"];
  let highWater = 0;
  for (let day = 0; day < 180; day++) {
    const cache = new KvCache(host.ether.kv, host.now, sweep);
    const ymd = (offset: number) => new Date(host.now() + offset * DAY).toISOString().slice(0, 10).replaceAll("-", "");
    for (const league of leagueIds) cache.write(`sb:${league}:${ymd(0)}:us`, [], 300_000);
    for (const league of ["f1", "pga", "ufc"]) {
      for (const span of [1, 7]) cache.write(`sb:${league}:${ymd(-3)}-${ymd(span)}:us`, [], 300_000);
    }
    highWater = Math.max(host.kv.size, highWater);
    host.advance(DAY / 2);
    const details = new KvCache(host.ether.kv, host.now, sweep);
    for (let i = 0; i < 20; i++) details.write(`ev:nba:${day * 20 + i}:us`, {}, 300_000);
    highWater = Math.max(host.kv.size, highWater);
    host.advance(DAY / 2);
  }
  assert.ok(host.kv.size < 750, `live keys: ${host.kv.size}`);
  assert.ok(highWater < 750, `high-water mark: ${highWater}`);
  assert.equal(host.counts.scans, 360, "at most one sweep per write batch");
  t.diagnostic(`180 days of 20 slate and 20 detail writes/day: ${host.kv.size} keys at end, peak ${highWater}`);
});

test("cache writes still work when kv.list is unavailable", () => {
  const values = new Map<string, string>();
  const cache = new KvCache({
    get: (key) => values.get(key) ?? null,
    put: (key, value) => { values.set(key, value); },
    delete: (key) => { values.delete(key); },
  }, () => 1_000_000);
  cache.write("sb:nba:current:us", [], 300_000);
  assert.deepEqual(cache.read("sb:nba:current:us")?.value, []);
});


test("a game remains openable after two handlers interleave date-index writes", () => {
  const firstDay = "2026-11-20";
  const secondDay = "2026-11-21";
  const first = nbaSlate(firstDay, 1);
  const second = nbaSlate(secondDay, 1);
  const host = createMockHost({
    settings: { leagues: ["nba"] },
    nowMs: Date.parse("2026-11-22T12:00:00Z"),
    httpOverride: ({ url }) => {
      if (url.includes("/summary")) return { status: 404, headers: {}, body: "" };
      const day = new URL(url).searchParams.get("dates");
      const slate = day === "20261120" ? first : day === "20261121" ? second : { events: [] };
      return { status: 200, headers: {}, body: JSON.stringify(slate) };
    },
  });
  const a = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const b = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const list = (day: string) => ({
    path: "/ether/v1/live/sports/events",
    query: { from: day, to: `${day}T23:59:59Z` },
  });
  const indexKey = "scoreboard-dates:nba";
  const read = host.ether.kv.get;
  let interleave = true;
  host.ether.kv.get = (key) => {
    const snapshot = read(key);
    if (key === indexKey && interleave) {
      interleave = false;
      const response = b(list(secondDay));
      assert.equal(response.status, 200);
      assert.ok((response.body as EventsResponse).events.some((event) => event.id === `nba-${second.events[0].id}`));
    }
    return snapshot;
  };
  assert.equal(a(list(firstDay)).status, 200);
  const index = JSON.parse(host.kv.get(indexKey)!).value;
  assert.ok(index[first.events[0].id]);
  assert.equal(index[second.events[0].id], undefined, "the interleaving must drop the second hint");
  assert.ok(host.kv.has("sb:nba:20261121:us"));

  const path = `/ether/v1/live/sports/events/nba-${second.events[0].id}`;
  const calls = host.urls.length;
  const lookups = host.counts.scans;
  const detail = b({ path });
  assert.equal(detail.status, 200);
  assert.equal((detail.body as LiveEventDetail).id, `nba-${second.events[0].id}`);
  assert.match(host.urls.at(-1)!, /dates=20261121/);
  assert.equal(host.urls.length - calls, 2, "only the summary and its dated scoreboard are fetched");
  assert.equal(host.counts.scans - lookups, 1, "only a lost hint needs the cache lookup");
  assert.equal(b({ path }).status, 200);
  assert.equal(host.urls.length - calls, 2, "a recovered detail is cached");
  assert.equal(host.counts.scans - lookups, 1);
});

function sportsDoc(name = "sports") {
  return JSON.parse(readFileSync(new URL("../screens/" + name + ".json", import.meta.url), "utf8"));
}

test("All and NBA keep live games on cold open and refresh either side of local midnight", () => {
  // Ether requests whole UTC days covering the viewer's day. Cover quarter-hour
  // offsets including the date line, plus short and long local days at DST.
  const path = "/ether/v1/live/sports/events";
  for (let offset = -720; offset <= 840; offset += 15) {
    for (const minute of [-1, 1]) {
      const nowMs = Date.UTC(2026, 11, 29, 0, minute - offset);
      const slateDay = new Date(nowMs - 5 * 3600000).toISOString().slice(0, 10);
      const slate = nbaSlate(slateDay, 8);
      for (const game of slate.events) {
        const comp = game.competitions[0];
        game.date = comp.date = comp.startDate = new Date(nowMs - 90 * 60000).toISOString();
        game.status = comp.status = { period: 3, type: { state: "in", name: "STATUS_IN_PROGRESS" } };
      }
      const host = createMockHost({
        settings: { leagues: ["nba", "nhl"] }, nowMs,
        httpOverride: ({ url }) => ({ status: 200, headers: {}, body: JSON.stringify(
          url.includes("/nba/") && url.includes("dates=" + slateDay.replaceAll("-", "")) ? slate : { events: [] },
        ) }),
      });
      const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });

      const query = (width: number, league: string) => {
        const midnight = Math.floor((host.now() + offset * 60000) / DAY) * DAY - offset * 60000;
        const ids = new Set<string>();
        for (let start = Math.floor(midnight / DAY) * DAY; start < midnight + width * 3600000; start += DAY) {
          const res = handle({ path, query: { league, from: new Date(start).toISOString(), to: new Date(start + DAY).toISOString() } });
          const events = (res.body as EventsResponse).events;
          for (const e of events) if (e.status.state === "in") ids.add(e.id);
        }
        assert.equal(ids.size, 8, JSON.stringify({ offset, minute, width, league, now: host.now() }));
      };
      query(24, "");
      host.advance(301_000);
      query(24, "");
      query(24, "nba");
      query(25, "");
      query(23, "");
    }
  }
});

test("hidden scores keep live badges, channel lines and no dangling separator", () => {
  for (const name of ["sports", "game"]) {
    const doc = sportsDoc(name);
    let count = 0;
    JSON.stringify(doc, (_, item) => {
      if (item?.template === "vela:liveBadge") {
        count++;
        assert.ok(!item.when.some((w: any) => w.test.endsWith(".spoiler")));
      }
      if (item?.with?.text) assert.notEqual(item.with.text, "{e.league.label} · {e.detail}");
      return item;
    });
    assert.ok(count);
  }
  const nodes = sportsDoc().templates.cardLine.children;
  for (const field of ["e.watch.primary.channelId", "e.watch.airing.0.name"]) {
    assert.ok(nodes.some((n: any) => n.type === "text" && n.when.some((w: any) => w.test === field && !w.not) &&
      !n.when.some((w: any) => w.test === "e.spoiler" || w.value === "upcoming")));
  }
});

test("upcoming broadcaster has a separator beside the local time or a dedicated line", () => {
  const nodes = sportsDoc().templates.cardMeta.children[0].children;
  const inline = nodes.find((item: any) => item.when?.some((w: any) => w.test === "src.displayOptions.scheduledBroadcasts"));
  assert.match(inline.with.text, /^· /);
  const game = sportsDoc("game");
  assert.match(game.templates.gameAiring.text, /watch\.airing\.0\.name/);
  assert.doesNotMatch(game.templates.gameAiring.text, /start\|start/);
});

test("broadcast settings have short distinct labels and explain the default in both languages", () => {
  for (const locale of ["en", "fr"]) {
    const labels = JSON.parse(readFileSync(new URL("../i18n/" + locale + ".json", import.meta.url), "utf8"));
    const options = ["vela_only", "live_only", "status"].map(key => labels["broadcast_display_" + key]);
    assert.equal(new Set(options).size, 3);
    assert.ok(options.every(label => label.length <= 17));
    assert.match(labels.setting_broadcast_display_hint, /default|défaut/i);
  }
});

test("league chips follow configured order independently of score changes", () => {
  const host = createMockHost({ settings: { leagues: ["nhl", "nba", "nfl"] } });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const doc = sportsDoc();
  const { route } = doc.sources.leagues;
  const read = () => (handle({ method: "POST", path: "/ether/v1/screens/sports/sources/" + route }).body as any).value.leagues;
  assert.deepEqual(read().map((l: any) => l.id), ["nhl", "nba", "nfl"]);
  host.advance(301_000);
  assert.deepEqual(read().map((l: any) => l.id), ["nhl", "nba", "nfl"]);
  assert.equal(host.urls.length, 0);
});

test("02:14 UTC includes only prior live games and never replaces a fresh final", () => {
  const yesterday = nbaSlate("2026-12-28", 3);
  const today = nbaSlate("2026-12-29", 1);
  const setState = (game: any, state: string) => {
    game.status = game.competitions[0].status = { type: { state } };
  };
  setState(yesterday.events[0], "in");
  setState(yesterday.events[1], "post");
  setState(yesterday.events[2], "in");
  today.events[0].id = yesterday.events[2].id;
  setState(today.events[0], "post");
  let failure = "";
  const host = createMockHost({
    nowMs: Date.parse("2026-12-29T02:14Z"), settings: { leagues: ["nba"] },
    httpOverride: ({ url }) => {
      const prior = url.includes("dates=20261228");
      if (prior && failure) return { status: failure === "offline" ? 503 : 200, headers: {}, body: "{" };
      return { status: 200, headers: {}, body: JSON.stringify(prior ? yesterday : today) };
    },
  });
  const run = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const read = () => (run({ path: "/ether/v1/live/sports/events",
    query: { from: "2026-12-29", to: "2026-12-30" } }).body as EventsResponse);
  const first = read();
  assert.equal(first.nextPollSec, 15);
  assert.deepEqual(first.events.map(e => [e.id, e.status.state]), [
    ["nba-" + yesterday.events[0].id, "in"], ["nba-" + today.events[0].id, "post"],
  ]);
  assert.deepEqual(read(), first);
  assert.equal(host.urls.length, 2);
  host.advance(16_000);
  failure = "offline";
  assert.deepEqual(read(), first, "one failed refresh keeps only the live carry and the fresh final");
  assert.equal(host.urls.length, 3);
  host.advance(9 * 60_000);
  failure = "malformed";
  const partial = read();
  assert.deepEqual(partial.events[0], first.events[0], "the fallback keeps the old timestamp on parse failure");
  assert.deepEqual(partial.events.map(e => e.status.state), ["in", "post"]);
  assert.equal(partial.nextPollSec, 15);
  host.advance(2 * 60_000);
  assert.deepEqual(read().events.map(e => e.status.state), ["post"], "failures never renew the grace period");
  failure = "";
  setState(yesterday.events[0], "post");
  setState(yesterday.events[1], "in");
  assert.deepEqual(read().events.map(e => [e.id, e.status.state]), [
    ["nba-" + yesterday.events[1].id, "in"], ["nba-" + today.events[0].id, "post"],
  ]);
});

test("a UTC day requested just before rollover already includes the running game", () => {
  const host = createMockHost({
    nowMs: Date.parse("2026-12-31T23:59:55Z"), settings: { leagues: ["nba"] },
    httpOverride: ({ url }) => {
      const slate = nbaSlate("2026-12-31", url.includes("dates=20261231") ? 1 : 0);
      for (const game of slate.events) game.status = game.competitions[0].status = { type: { state: "in" } };
      return { status: 200, headers: {}, body: JSON.stringify(slate) };
    },
  });
  const run = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const result = run({ path: "/ether/v1/live/sports/events", query: { from: "2027-01-01", to: "2027-01-02" } });
  assert.equal((result.body as EventsResponse).events[0]?.status.state, "in");
  assert.equal(host.urls.length, 2, "tomorrow only needs today as its extra dated slate");
});

test("a resumed game on the shared current feed also reaches All and NBA", () => {
  const slate = nbaSlate("2026-12-27", 1);
  const game = slate.events[0];
  game.status = game.competitions[0].status = { type: { state: "in" } };
  const host = createMockHost({
    nowMs: Date.parse("2026-12-29T02:14Z"), settings: { leagues: ["nba"] },
    httpOverride: ({ url }) => ({
      status: 200, headers: {}, body: JSON.stringify(url.includes("dates=") ? { events: [] } : slate),
    }),
  });
  const run = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const path = "/ether/v1/live/sports/events";
  const read = (query: Record<string, string>) => (run({ path, query }).body as EventsResponse).events;
  assert.equal(read({}).length, 1);
  for (const league of ["", "nba"]) {
    assert.deepEqual(read({ from: "2026-12-29", to: "2026-12-30", league }).map(e => e.id), ["nba-" + game.id]);
  }
  assert.equal(host.urls.filter(url => !url.includes("dates=")).length, 1);
  host.advance(16_000);
  assert.deepEqual(read({ from: "2026-12-29", to: "2026-12-30" }).map(e => e.id), ["nba-" + game.id]);
  assert.equal(host.urls.filter(url => !url.includes("dates=")).length, 2);
});

test("hidden finals and canceled games keep their label even with channel metadata", () => {
  const lines = sportsDoc().templates.cardLine.children.filter((n: any) => n.type === "text");
  for (const phase of ["final", "off"]) {
    for (const channel of ["e.watch.primary.channelId", "e.watch.airing.0.name", ""]) {
      const values: Record<string, string> = { "e.spoiler": "true", "e.phase": phase, [channel]: "channel" };
      const visible = lines.filter((n: any) => n.when.every(({ test, is, value, not = false }: any) =>
        (is === "eq" ? values[test] === value : is === "ne" ? values[test] !== value : !!values[test]) !== not));
      assert.deepEqual(visible.map((n: any) => n.text), ["{s:spoilersHidden}"]);
    }
  }
});

test("All and NBA keep a followed live game in hero, also and live across action rereads", () => {
  // Ether handles both actions itself, then rereads the same page with All=true.
  // Replay the plugin requests for that read after the 15 s live cache expires.
  const doc = sportsDoc();
  const actions = new Set<string>();
  JSON.stringify(doc, (_, item) => {
    if (item?.action === "plugin") actions.add(item.args.name);
    return item;
  });
  assert.deepEqual([...actions].sort(), ["ether.favorite", "ether.spoilerFree"]);
  const slate = nbaSlate("2026-12-28", 1);
  const game = slate.events[0];
  game.status = game.competitions[0].status = { type: { state: "in" } };
  const id = "nba-" + game.id;
  for (const league of ["nba", ""]) {
    let offline = false;
    const host = createMockHost({
      nowMs: Date.parse("2026-12-29T02:14Z"), settings: { leagues: ["nba", "nhl"] },
      httpOverride: ({ url }) => {
        const prior = url.includes("/nba/") && url.includes("dates=20261228");
        return { status: prior && offline ? 503 : 200, headers: {}, body: JSON.stringify(prior ? slate : { events: [] }) };
      },
    });
    const run = createSportsHandler({ getEther: () => host.ether, now: host.now });
    const feed = (from: string, to: string) => (run({
      path: "/ether/v1/live/sports/events", query: { from, to, league },
    }).body as EventsResponse).events;
    const week = () => feed("2026-12-28", "2027-01-05");
    const team = week()[0].competitors[0].id;
    const read = (followed: boolean) => {
      // Read the day first. A concurrent week read must not be needed to warm it.
      const day = feed("2026-12-29", "2026-12-30");
      const result: Record<string, string[]> = {};
      for (const key of ["hero", "also", "live", "yours"]) {
        const { query, from, limit } = doc.sources[key];
        assert.equal(from, "liveEvents");
        assert.equal(query.league, "{param.league}");
        const events = query.window === "week" ? week() : day;
        result[key] = events.filter(e => (!query.state || query.state.includes(e.status.state)) &&
          (!query.favorites || (followed && e.competitors.some(c => c.id === team))))
          .slice(0, limit).map(e => e.id);
      }
      return result;
    };
    const get = read(false);
    assert.deepEqual(get, { hero: [id], also: [id], live: [id], yours: [] });
    for (const [action, followed] of [["star on", true], ["hide", true], ["show", true], ["star off", false]] as const) {
      host.advance(16_000);
      offline = action === "hide";
      const after = read(followed);
      assert.deepEqual(after, { ...get, yours: followed ? [id] : [] }, action);
      assert.deepEqual(read(followed), after, action + " then GET");
    }
  }
});

test("Sports documents use literal fallbacks and localise screen strings by key", () => {
  const { contributes, strings } = (loadJSON("../manifest.json") as any).ether;
  const paths = [
    ...contributes.screens.flatMap((s: any) => Object.values(s.pages)),
    ...contributes.surfaces.map((s: any) => s.document),
  ].flat();
  for (const path of paths) {
    const doc = loadJSON("../" + path) as any;
    // Ether substitutes table entries by key. All branches, including loading
    // and failure templates, reach Vela without expanding inline $t: values.
    assert.doesNotMatch(JSON.stringify(doc), /\$t:/, path);
    for (const [locale, file] of Object.entries(strings)) {
      const labels = loadJSON("../" + file) as Record<string, string>;
      const served = Object.fromEntries(Object.entries(doc.strings ?? {}).map(([k, v]) => [k, labels[k] ?? v]));
      assert.doesNotMatch(JSON.stringify({ ...doc, strings: served }), /\$t:/, path + " " + locale);
      if (path !== "screens/sports.json") continue;
      for (const key of ["noStandings", "standingsFailed", "scheduleHint", "scheduleFailed"]) {
        assert.ok(labels[key]?.trim(), locale + " " + key);
        assert.equal(served[key], labels[key]);
        if (locale === "en") assert.equal(doc.strings[key], labels[key]);
      }
    }
  }
});

test("Schedule, standings and ticker require settled sources for empty states", () => {
  const sports = sportsDoc();
  const ticker = loadJSON("../surfaces/ticker.json") as any;
  function check(node: any, source: string, key: string, guards: any[] = []): number {
    const conditions = [...guards, ...(node.when ?? [])];
    if (node.text === "{s:" + key + "}") {
      for (const [suffix, negative] of [["", false], [".$pending", true], [".$error", true]] as const) {
        assert.ok(conditions.some(w => w.test === "src." + source + suffix && !!w.not === negative), source + suffix);
      }
      return 1;
    }
    return (node.children ?? []).reduce((n: number, child: any) => n + check(child, source, key, conditions), 0);
  }
  assert.equal(check(sports.tree, "schedule", "noGames"), 1);
  assert.equal(check(sports.tree, "standings", "noStandings"), 1);
  assert.equal(check(ticker.tree, "live", "noGames"), 1);
});

test("Your teams never reports an empty schedule during a timeout or retry", () => {
  const section = sportsDoc().tree.children.find((child: any) => child.id === "favorites");
  const visible = (state: Record<string, any>) => {
    const labels: string[] = [];
    function walk(node: any) {
      if (node.when?.some(({ test, is, value, not = false }: any) => {
        const v = state[test];
        const match = is === "eq" ? String(v) === value : is === "gt" ? v > Number(value) : !!v;
        return match === not;
      })) return;
      if (node.text) labels.push(node.text);
      if (node.template === "eventShelf") labels.push("games");
      node.children?.forEach(walk);
    }
    walk(section);
    return labels;
  };
  const viewer = { "src.viewer.favouriteCount": 2, "src.schedule.days.0": { date: "2026-12-29" } };
  const timeout = { ...viewer, "src.yours.$error": "timeout" };
  assert.deepEqual(visible(timeout), ["{s:scheduleFailed}"]);
  assert.deepEqual(visible({ ...timeout, "src.yours.$pending": true }), []);
  assert.deepEqual(visible({ ...viewer, "src.yours.$pending": true }), []);
  assert.deepEqual(visible(viewer), []);

  assert.deepEqual(visible({ ...viewer, "src.yours.events.0": "game" }), ["games"]);
  assert.deepEqual(visible({ "src.viewer.favouriteCount": 0 }), ["{s:noFavourites}"]);
  // After following a team, Vela can retain the old empty source and
  // withhold a retryable error. Never infer an empty day from that source.
  assert.deepEqual(visible({ ...viewer, "src.yours": { events: [] }, "src.yours.$pending": true }), []);
  assert.deepEqual(visible({ ...viewer, "src.yours": { events: [] }, "src.schedule.days.0": undefined }), []);
  assert.deepEqual(visible({ ...timeout, "src.yours": { events: [] } }), ["{s:scheduleFailed}"]);
  assert.deepEqual(visible({ ...timeout, "src.yours": { events: [] }, "src.yours.$pending": true }), []);
  assert.deepEqual(visible({ ...viewer, "src.yours": { events: [] } }), ["{s:scheduleHint}"]);
  assert.deepEqual(visible({ ...viewer, "src.yours": { events: ["event"] }, "src.yours.events.0": "event" }), ["games"]);
});

test("the seven schedule tabs show counts only for the five interior dates", () => {
  const doc = sportsDoc();
  const schedule = doc.tree.children.find((child: any) => child.id === "schedule");
  const tabs = schedule.children.find((child: any) => child.type === "tabs");
  assert.equal(tabs.over, "src.schedule.days");
  assert.equal(tabs.label, "{d.date|day}");
  assert.equal(tabs.value, "{d.date}");
  assert.equal(tabs.bind.param, "date");
  // Ether liveSchedule always emits offsets -2 through +4. At either edge
  // a provider date can be absent from the plugin's seven UTC scoreboards.
  assert.equal(tabs.count, "{$index|eq:0|then:,s:dayCount|with:n=d.count}");
  assert.equal(doc.strings.dayCount, "{$index|eq:6|then:,s:dayCountShown|with:n=arg.n}");
  assert.equal(doc.strings.dayCountShown, "{arg.n}");
});

test("upcoming cards reserve the full time and never repeat the footer network", () => {
  const { cardMeta, cardLine } = sportsDoc().templates;
  const meta = cardMeta.children[0].children;
  const kickoff = meta.filter((n: any) => ["{e.start|start}", "{e.detail}"].includes(n.with.text) &&
    n.when.some((w: any) => w.test === "e.phase" && w.is === "eq" && w.value === "upcoming"));
  assert.equal(kickoff.length, 2);
  for (const n of kickoff) assert.equal(n.style?.["flex-shrink"], "0");
  const top = meta.find((n: any) => n.with.text?.includes("e.watch.airing.0.name"));
  const bottom = cardLine.children.find((n: any) => n.text?.includes("e.watch.airing.0.name"));
  assert.ok(top.when.some((w: any) => w.test === "e.watch.primary.channelId" && !w.not));
  assert.ok(bottom.when.some((w: any) => w.test === "e.watch.primary.channelId" && w.not));
});

test("delayed games keep the reason and a single separate broadcaster in every display mode", () => {
  const board = JSON.parse(FIXTURES["football/nfl/scoreboard"]);
  const game = board.events.find((e: any) => e.id === "401873066");
  board.events = [game];
  const summary = JSON.parse(FIXTURES["football/nfl/summary?event=401873066"]);
  summary.broadcasts = [];
  for (const competition of [game.competitions[0], summary.header.competitions[0]]) {
    competition.status = { type: { name: "STATUS_DELAYED", state: "pre", shortDetail: "Delayed" } };
    competition.geoBroadcasts = [{ type: { shortName: "TV" }, media: { shortName: "ESPN2" }, region: "us" }];
    competition.broadcasts = [{ names: ["ESPN2"] }];
  }
  game.status = game.competitions[0].status;
  for (const broadcastDisplay of ["vela_only", "live_only", "status"]) {
    const host = createMockHost({
      settings: { leagues: ["nfl"], region: "us", broadcastDisplay },
      httpOverride: ({ url }) => ({
        status: 200, headers: {}, body: JSON.stringify(url.includes("/summary") ? summary : board),
      }),
    });
    const run = createSportsHandler({ getEther: () => host.ether, now: host.now });
    const path = "/ether/v1/live/sports/events";
    const event = (run({ path }).body as EventsResponse).events[0];
    const detail = run({ path: path + "/" + event.id }).body as LiveEventDetail;
    for (const e of [event, detail]) {
      assert.equal(e.status.state, "delayed");
      assert.equal(e.status.detail, "Delayed", broadcastDisplay);
      assert.deepEqual(e.broadcasts?.map(b => b.name), ["ESPN2"]);
    }
  }
  // The all-mode rendering test checks the same delayed status and channel on every card.
});

test("live clocks and network names appear only once on hero and compact cards", () => {
  const board = JSON.parse(FIXTURES["football/nfl/scoreboard"]);
  const game = board.events.find((e: any) => e.id === "401873066");
  board.events = [game];
  const summary = JSON.parse(FIXTURES["football/nfl/summary?event=401873066"]);
  summary.broadcasts = [];
  for (const competition of [game.competitions[0], summary.header.competitions[0]]) {
    competition.status = { period: 4, displayClock: "1:40", type: { name: "STATUS_IN_PROGRESS", state: "in", shortDetail: "1:40 - 4th" } };
    competition.geoBroadcasts = ["ABTV", "ESPN"].map(shortName => ({ type: { shortName: "TV" }, media: { shortName }, region: "us" }));
    competition.broadcasts = [{ names: ["ABTV", "ESPN"] }];
  }
  game.status = game.competitions[0].status;
  for (const broadcastDisplay of ["vela_only", "live_only", "status"]) {
    const host = createMockHost({
      settings: { leagues: ["nfl"], region: "us", broadcastDisplay },
      httpOverride: ({ url }) => ({
        status: 200, headers: {}, body: JSON.stringify(url.includes("/summary") ? summary : board),
      }),
    });
    const run = createSportsHandler({ getEther: () => host.ether, now: host.now });
    const path = "/ether/v1/live/sports/events";
    const event = (run({ path }).body as EventsResponse).events[0];
    const detail = (run({ path: path + "/" + event.id }).body as LiveEventDetail);
    for (const e of [event, detail]) {
      assert.equal(e.status.detail, "Q4 · 1:40", broadcastDisplay);
      // Ether suppresses a situation matching status.detail or status.clock exactly.
      assert.equal(e.situation?.Clock, e.status.detail);
      assert.deepEqual(e.broadcasts?.map(b => b.name).sort(), ["ABTV", "ESPN"]);
    }
  }
});

test("live broadcast placement moves the hero airing and keeps a single compact channel", () => {
  const templates = sportsDoc().templates;
  for (const liveBroadcasts of [undefined, false, true]) {
    for (const primary of [false, true]) {
      for (const hidden of [false, true]) {
        const fields: Record<string, unknown> = {
          "src.displayOptions.liveBroadcasts": liveBroadcasts,
          "e.phase": "live",
          "e.watch.primary.channelId": primary ? "watchable" : undefined,
          "e.watch.airing.0.name": "ABTV",
          "e.spoiler": hidden,
          "e.detail": hidden ? undefined : "Q4 · 1:40",
        };
        function visible(node: any): string[] {
          for (const { test, is, value, not } of node.when ?? []) {
            const actual = fields[test];
            const match = is === "eq" ? actual === value : is === "ne" ? actual !== value : !!actual;
            if (not ? match : !match) return [];
          }
          if (node.template === "heroAiring") return visible(templates.heroAiring);
          const text = node.with?.text ?? node.text ?? "";
          return [text, ...(node.children ?? []).flatMap(visible)];
        }
        const mentions = (nodes: string[], key: string) => nodes.filter(t => t.includes(key)).length;
        const hero = visible(templates.heroCard);
        const footer = visible(templates.heroCard.children.at(-1));
        assert.equal(mentions(hero, "airing.0.name"), liveBroadcasts || !primary ? 1 : 0);
        assert.equal(mentions(footer, "airing.0.name"), !liveBroadcasts && !primary ? 1 : 0);
        for (const compact of [visible(templates.miniCard), [...visible(templates.cardMeta), ...visible(templates.cardLine)]]) {
          assert.equal(mentions(compact, "airing.0.name"), primary ? 0 : 1);
          assert.equal(mentions(compact, "primary.name"), primary ? 1 : 0);
        }
      }
    }
  }
});

test("Vela-only setting scope and contributor credit appear in both locales and release notes", () => {
  for (const locale of ["en", "fr"]) {
    const labels = JSON.parse(readFileSync(new URL("../i18n/" + locale + ".json", import.meta.url), "utf8"));
    assert.match(labels.setting_broadcast_display_label, /Vela/);
    assert.match(labels.setting_broadcast_display_hint, /^[^.!?]{1,119}\.$/, locale);
    assert.match(labels.setting_broadcast_display_hint, locale === "en" ? /Vela’s Sports page only/i : /page Sports de Vela uniquement/i);
  }
  const notes = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").split("## 2.1.0")[0];
  assert.match(notes, /next to game status.*Vela/i);
  assert.match(notes, /Kakasanti \(drondeseries\)/);
});

test("one clock and one airing per Sports card and game page in all three modes", () => {
  const sports = sportsDoc(), game = sportsDoc("game");
  const failures: string[] = [];
  for (const mode of ["vela_only", "live_only", "status"]) {
    for (const state of ["in", "pre", "delayed"]) {
      const phase = state === "in" ? "live" : "upcoming";
      const nearStatus = state === "in" ? mode !== "vela_only" : mode === "status";
      for (const scored of state === "in" ? [false, true] : [false]) {
        const data: Record<string, unknown> = {
          "src.displayOptions.liveBroadcasts": mode !== "vela_only",
          "src.displayOptions.scheduledBroadcasts": mode === "status",
          "e.phase": phase, "e.state": state, "e.sides": true, "e.scored": scored,
          "e.detail": state === "pre" ? "" : state === "in" ? "Q4 · 1:40" : "Delayed",
          "e.watch.airing.0.name": "ABTV",
        };
        function visible(node: any): string[] {
          for (const { test, is, value, not } of node.when ?? []) {
            const actual = data[test.replace(/^src\.game\.event\./, "e.")];
            const matches = is === "eq" ? actual === value : is === "ne" ? actual !== value : !!actual;
            if (not ? matches : !matches) return [];
          }
          const template = game.templates[node.template] ?? sports.templates[node.template];
          if (template && !node.with?.text) return visible(template);
          return [node.text ?? node.with?.text ?? "", ...(node.children ?? []).flatMap(visible)];
        }
        const { heroCard, miniCard, cardMeta, cardLine } = sports.templates;
        for (const [name, rows] of Object.entries({
          hero: visible(heroCard), mini: visible(miniCard),
          compact: [...visible(cardMeta), ...visible(cardLine)], details: visible(game.tree),
        })) {
          const label = [mode, state, scored, name].join("/");
          const time = state === "pre" ? ".start|start}" : ".detail";
          const times = rows.filter(t => t.includes(time)).length;
          const networks = rows.filter(t => t.includes(".watch.airing.0.name")).length;
          if (times !== 1 || networks !== 1) failures.push(label + " times=" + times + " networks=" + networks);
        }
        const score = game.tree.children.find((section: any) => section.id === "score");
        const inStatus = visible(score).some(t => t.includes(".watch.airing.0.name"));
        if (inStatus !== nearStatus) failures.push(mode + "/" + state + " detail placement");
      }
    }
  }
  assert.deepEqual(failures, []);
});

function sportsTabText(doc: ReturnType<typeof sportsDoc>, text: string, data: Record<string, string>): string {
  const fill = (s: string): string => s.replace(/\{([^}]+)\}/g, (_, hole) => {
    const [key, choice] = hole.split("|then:");
    const value = key.startsWith("s:") ? fill(doc.strings[key.slice(2)]) : data[key] || "";
    if (!choice) return value;
    const branch = choice.split(",")[value ? 0 : 1];
    return branch ? fill(doc.strings[branch.slice(2)]) : "";
  });
  return fill(text);
}

test("standings mark the returned league without pinning another page parameter", () => {
  const doc = sportsDoc();
  const tabs = doc.templates.standingsPicker;
  assert.equal(tabs.bind.param, "standingsLeague");
  assert.ok(!tabs.pin);
  assert.equal(tabs.default, "{s:standingsInitial}");
  assert.equal(doc.sources.standings.league, "{param.league}{param.standingsLeague}");
  assert.ok(!JSON.stringify(doc).includes("standingsPicker.opening"));
  const section = doc.tree.children.find((n: any) => n.id === "standings");
  const picker = section.children.find((n: any) => n.template === "standingsPicker");
  assert.ok(!picker.when.some((w: any) => w.test.startsWith("src.standings.")));
  const heading = section.children.find((n: any) => n.with?.text === "{s:standingsOf}");
  const table = section.children.find((n: any) => n.over === "src.standings.tables");
  const match = { test: "src.standings.league.id", is: "eq", value: "{s:standingsSelection}" };
  for (const node of [heading, table]) assert.deepEqual(node.when.find((w: any) => w.test === match.test), match);
  const selected = (data: Record<string, string>) => sportsTabText(doc, match.value, data);
  for (const id of ["nhl", "nba", "nfl", ""]) {
    // An older Ether can omit the league id on an unfiltered read.
    const data = { "src.standings.league.id": id, "src.standingsPicker.leagues.0.id": "nfl" };
    assert.equal(sportsTabText(doc, tabs.default, data), id || "nfl");
    assert.equal(selected(data), id);
    assert.equal(selected({ ...data, "param.standingsLeague": "mlb" }), "mlb");
    assert.equal(selected({ ...data, "param.league": "epl" }), "epl");
  }
});

test("fast opening of standings and teams pins only teams and hides an old league on an early tap", () => {
  const doc = sportsDoc();
  const section = doc.tree.children.find((n: any) => n.id === "teams");
  const tabs = section.children.find((n: any) => n.bind?.param === "teamsLeague");
  assert.equal(tabs.pin, true);
  assert.equal(tabs.default, "{src.teams.opening}");
  assert.ok(!doc.templates.standingsPicker.pin);
  const shelf = section.children.find((n: any) => n.over === "src.teams.entities");
  const guard = shelf.when.find((w: any) => w.test === "src.teams.opening");
  assert.equal(guard.is, "eq");
  const visible = (opening: string, chosen: string) => opening === sportsTabText(doc, guard.value, {
    "src.teams.opening": opening, "param.teamsLeague": chosen,
  });
  assert.ok(visible("ncaam", ""));
  assert.ok(!visible("nba", "mlb"));
  assert.ok(visible("mlb", "mlb"));
  assert.ok(!visible("ncaam", "nba"));
});

test("standings label the unnamed fallback with the first eligible league and clear it during a switch", () => {
  const host = createMockHost({ settings: { leagues: ["boxing", "nfl", "nba"] } });
  const handle = createSportsHandler({ getEther: () => host.ether, now: host.now });
  const picker = handle({ method: "POST", path: "/ether/v1/screens/sports/sources/standings-picker" });
  const first = (picker.body as any).value.leagues[0];
  assert.equal(first.id, "nfl");
  assert.equal((handle({ path: "/ether/v1/live/sports/standings" }).body as StandingsResponse).tables.length > 0, true);
  assert.match(host.urls[0]!, /football\/nfl\/standings/);
  const doc = sportsDoc();
  const data = { "src.standingsPicker.leagues.0.id": first.id, "src.standingsPicker.leagues.0.label": first.label };
  for (const id of ["standings", "standings-empty"]) {
    const box = doc.tree.children.find((n: any) => n.id === id);
    const fallback = box.children.find((n: any) => n.template === "heading" && n.when.some((w: any) => w.test === "src.standings.league.name" && w.not));
    const text = (params: Record<string, string>) => sportsTabText(doc, fallback.with.text, { ...data, ...params });
    assert.equal(text({}), "NFL standings");
    assert.equal(text({ "param.standingsLeague": "nba" }), "Standings");
    assert.equal(text({ "param.league": "epl" }), "Standings");
    assert.equal(sportsTabText(doc, fallback.with.text, {}), "Standings");
  }
});
