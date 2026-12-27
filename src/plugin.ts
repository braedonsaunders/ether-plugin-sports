import {
  createSportsHandler,
  parseSettings as parseSportsSettings,
  validateConfigureBody as validateSportsConfigure,
} from "./sports/handler.ts";

/**
 * Unified Sports & Live Events plugin (community.live-events v0.11.0-dev.5).
 *
 * Replaces individual per-sport M3U plugins with a single KV-cached source:
 * - Blocks empty numbered channel slots (FLSP 0908, Paramount 040, DAZN 086 CA, etc.),
 *   bare placeholders, studio shows, rebroadcasts, expired timestamped events, and
 *   opponent-less minor-league slots
 * - In default "active_events" mode, keeps all real non-expired named events from the
 *   M3U playlist without in-sandbox stream probing (so CDN edge redirects work via Ether)
 * - Matches against all 17 ESPN leagues (including F1, PGA, UFC) for logos & guide enrichment
 * - Formats titles and 3-stage EPG for org.ether.sports auto-matching
 * - Deduplicates events while keeping multiple stream URLs for failover
 */

type Request = {
  method?: string;
  path: string;
  query?: Record<string, string[] | string>;
  headers?: Record<string, string>;
  body?: unknown;
  settings?: Record<string, unknown>;
};

type FetchRequest = {
  timeoutMs?: number;
  url: string;
  method?: string;
  headers?: Record<string, string>;
};

type FetchResponse = {
  status: number;
  body: string;
  headers?: Record<string, string>;
};

type FetchManyResult = FetchResponse | { error: { code?: string; message?: string } };

type EtherLiveTVGroup = {
  name: string;
  channels: number;
  adult?: boolean;
  excluded?: boolean;
};

type EtherLiveTVSource = {
  id: string;
  name: string;
  kind: string;
  priority?: number;
  channelCount: number;
  groups?: EtherLiveTVGroup[];
  updatedAt?: string;
};

type EtherLiveTVChannelsOptions = {
  groups?: string[];
  includeExcluded?: boolean;
  includeDisabled?: boolean;
  limit?: number;
  cursor?: string;
};

type EtherLiveTVChannel = {
  id: string;
  sourceId: string;
  name: string;
  group?: string;
  number?: string;
  logo?: string;
  guideId?: string;
  tvgName?: string;
  adult?: boolean;
  excluded?: boolean;
  enabled: boolean;
  streamRef: string;
};

type EtherLiveTVChannelsPage = { channels: EtherLiveTVChannel[]; nextCursor: string; truncated: boolean };

declare const ether: {
  settings?: { get(key?: string): unknown };
  secret?: { get(name: string): string };
  http: {
    fetch(req: FetchRequest): FetchResponse;
    fetchMany?(reqs: FetchRequest[], opts?: { concurrency?: number }): FetchManyResult[];
  };
  kv?: {
    get(key: string): string | null;
    put(key: string, value: string): void;
    delete?(key: string): void;
  };
  livetv?: {
    sources(): EtherLiveTVSource[];
    channels(sourceId: string, opts?: EtherLiveTVChannelsOptions): EtherLiveTVChannelsPage | EtherLiveTVChannel[];
  };
};

type SportKey =
  | "soccer"
  | "wnba"
  | "nba"
  | "nfl"
  | "nhl"
  | "mlb"
  | "ncaa"
  | "ufc"
  | "boxing"
  | "motorsports"
  | "tennis"
  | "golf"
  | "streaming"
  | "other";

type Programme = {
  id: string;
  channelId: string;
  title: string;
  start: string;
  stop: string;
  description: string;
};

type MarketScope = "all" | "top6" | "na_uk";
type EventDedupeMode = "merge_all" | "cross_source";

type StreamCandidate = {
  name: string;
  url: string;
  rawTitle?: string;
  sourceName?: string;
  sourcePriority?: number;
  sourceIndex?: number;
  targetGroup?: string;
};

type LiveEventCompetitorOut = {
  id: string;
  name: string;
  short?: string;
  abbr?: string;
  logo?: string;
  score?: string;
  home?: boolean;
  winner?: boolean;
};

type EventLiveMeta = {
  espnGameId?: string;
  leagueId: string;
  leagueName: string;
  leagueAbbr: string;
  state: "pre" | "in" | "delayed";
  detail: string;
  title: string;
  venue?: string;
  broadcasts?: string[];
  competitors: LiveEventCompetitorOut[];
  matchTerms?: string[];
};

type StoredLiveEvent = {
  espnGameId?: string;
  espnMatched: boolean;
  event: {
    id: string;
    feed: string;
    category: string;
    league: { id: string; name: string; abbr: string };
    title: string;
    start: string;
    status: { state: "pre" | "in" | "delayed" | "post"; detail?: string };
    competitors: LiveEventCompetitorOut[];
    venue?: string;
    broadcasts?: { name: string; kind: string }[];
    matchHints?: { terms?: string[]; callsigns?: string[] };
    updatedAt: string;
  };
};

type EventChannel = {
  id: string;
  guideId: string;
  name: string;
  number: string;
  group: string;
  logo: string;
  streams: StreamCandidate[];
  programmes: Programme[];
  espnMatched: boolean;
  isLive?: boolean;
  statusDetail?: string;
  startMs?: number;
  hasParsedStart?: boolean;
  liveMeta?: EventLiveMeta;
  sourcesSeen?: Set<number>;
  dedupeBasis?: string;
};

type LineupResult = {
  channels: EventChannel[];
  espnMatchedCount: number;
  rawFeedCount: number;
  sourceGroups?: string[];
};

type ParsedFeed = {
  rawTitle: string;
  cleanTitle: string;
  groupTitle: string;
  tvgId: string;
  streamId: string;
  logo: string;
  url: string;
  sport: SportKey;
  platform: string;
  parsedStartMs: number | null;
  epgText?: string;
  sourceName?: string;
  sourcePriority?: number;
  sourceIndex?: number;
};

type EspnTeamInfo = {
  displayName: string;
  shortDisplayName: string;
  name: string;
  location: string;
  abbreviation: string;
  logo: string;
  keys: string[];
};

type EspnGame = {
  id: string;
  leagueId: string;
  leagueLabel: string;
  sport: SportKey;
  name: string;
  startMs: number;
  venue: string;
  broadcasts: string[];
  home: EspnTeamInfo | null;
  away: EspnTeamInfo | null;
  tokens: string[];
  logo: string;
  isLive?: boolean;
  statusDetail?: string;
  state?: "pre" | "in" | "delayed" | "post";
  shortDetail?: string;
  awayScore?: string;
  homeScore?: string;
  awayWinner?: boolean;
  homeWinner?: boolean;
  endedAtMs?: number;
};

type TeamLogoEntry = { s: SportKey; l: string; k: string[] };

const LINEUP_TTL_MS = 300_000; // 5 minutes
const ESPN_TTL_MS = 120_000; // 2 minutes
const TICKARR_TTL_MS = 300_000; // 5 minutes (staggered off ESPN refresh)
const TEAMS_TTL_MS = 86_400_000; // 24 hours
const MAX_KV_BYTES = 4_000_000; // 4 MiB (within Ether's 50 MiB plugin KV quota)

const SPORT_LABELS: Record<SportKey, string> = {
  soccer: "Soccer",
  wnba: "WNBA",
  nba: "NBA",
  nfl: "NFL",
  nhl: "NHL",
  mlb: "MLB",
  ncaa: "NCAA",
  ufc: "UFC & MMA",
  boxing: "Boxing & PPV",
  motorsports: "Motorsports",
  tennis: "Tennis",
  golf: "Golf",
  streaming: "Peacock & Prime",
  other: "Other Events",
};

const SPORT_LOGOS: Record<SportKey, string> = {
  soccer: "https://a.espncdn.com/i/leaguelogos/soccer/500/23.png",
  wnba: "https://a.espncdn.com/i/teamlogos/leagues/500/wnba.png",
  nba: "https://a.espncdn.com/i/teamlogos/leagues/500/nba.png",
  nfl: "https://a.espncdn.com/i/teamlogos/leagues/500/nfl.png",
  nhl: "https://a.espncdn.com/i/teamlogos/leagues/500/nhl.png",
  mlb: "https://a.espncdn.com/i/teamlogos/leagues/500/mlb.png",
  ncaa: "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/espn-us.png",
  ufc: "https://a.espncdn.com/i/teamlogos/leagues/500/ufc.png",
  boxing: "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-kingdom/dazn-ppv-uk.png",
  motorsports: "https://a.espncdn.com/i/teamlogos/leagues/500/f1.png",
  tennis: "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/tennis-channel-us.png",
  golf: "https://a.espncdn.com/i/espn/misc_logos/500/pga_tour.png",
  streaming: "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/nbc-peacock-flat-us.png",
  other: "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-kingdom/sky-sports-main-event-uk.png",
};

const ESPN_TEAM_LEAGUES: { sport: SportKey; url: string }[] = [
  { sport: "nfl", url: "https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams?limit=50" },
  { sport: "nba", url: "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams?limit=50" },
  { sport: "nhl", url: "https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/teams?limit=50" },
  { sport: "mlb", url: "https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/teams?limit=50" },
  { sport: "wnba", url: "https://site.api.espn.com/apis/site/v2/sports/basketball/wnba/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.2/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.w.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/esp.2/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/ger.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/ger.2/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/ita.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/fra.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/ned.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/mex.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/por.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/tur.1/teams?limit=50" },
  { sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions/teams?limit=50" },
];

const GENERIC_TEAM_KEYS = new Set([
  "city",
  "united",
  "real",
  "club",
  "sport",
  "sports",
  "athletic",
  "inter",
  "union",
  "racing",
  "sporting",
  "dynamo",
  "olympic",
  "national",
  "red",
  "blue",
  "white",
  "black",
  "gold",
  "star",
  "women",
  "men",
  "under",
  "youth",
  "academy",
  "reserves",
  "ii",
  "iii",
  "fc",
  "sc",
  "ac",
  "as",
  "cd",
  "cf",
  "sv",
  "rb",
  "fk",
  "sk",
  "bk",
]);

const COUNTRY_FLAGS: [string, string][] = [
  ["northern ireland", "gb-nir"],
  ["dominican republic", "do"],
  ["equatorial guinea", "gq"],
  ["north macedonia", "mk"],
  ["czech republic", "cz"],
  ["chinese taipei", "tw"],
  ["united kingdom", "gb"],
  ["great britain", "gb"],
  ["united states", "us"],
  ["new caledonia", "nc"],
  ["korea republic", "kr"],
  ["cote d ivoire", "ci"],
  ["saudi arabia", "sa"],
  ["south africa", "za"],
  ["burkina faso", "bf"],
  ["sierra leone", "sl"],
  ["new zealand", "nz"],
  ["puerto rico", "pr"],
  ["south korea", "kr"],
  ["north korea", "kp"],
  ["el salvador", "sv"],
  ["ivory coast", "ci"],
  ["switzerland", "ch"],
  ["netherlands", "nl"],
  ["cape verde", "cv"],
  ["costa rica", "cr"],
  ["uzbekistan", "uz"],
  ["montenegro", "me"],
  ["kazakhstan", "kz"],
  ["mozambique", "mz"],
  ["luxembourg", "lu"],
  ["philippines", "ph"],
  ["guatemala", "gt"],
  ["australia", "au"],
  ["argentina", "ar"],
  ["indonesia", "id"],
  ["nicaragua", "ni"],
  ["palestine", "ps"],
  ["hong kong", "hk"],
  ["venezuela", "ve"],
  ["trinidad", "tt"],
  ["scotland", "gb-sct"],
  ["portugal", "pt"],
  ["colombia", "co"],
  ["paraguay", "py"],
  ["honduras", "hn"],
  ["zimbabwe", "zw"],
  ["tanzania", "tz"],
  ["thailand", "th"],
  ["slovenia", "si"],
  ["slovakia", "sk"],
  ["malaysia", "my"],
  ["ethiopia", "et"],
  ["cameroon", "cm"],
  ["bulgaria", "bg"],
  ["pakistan", "pk"],
  ["singapore", "sg"],
  ["england", "gb-eng"],
  ["austria", "at"],
  ["belgium", "be"],
  ["bolivia", "bo"],
  ["croatia", "hr"],
  ["czechia", "cz"],
  ["denmark", "dk"],
  ["ecuador", "ec"],
  ["estonia", "ee"],
  ["finland", "fi"],
  ["georgia", "ge"],
  ["germany", "de"],
  ["holland", "nl"],
  ["hungary", "hu"],
  ["iceland", "is"],
  ["ireland", "ie"],
  ["jamaica", "jm"],
  ["lebanon", "lb"],
  ["moldova", "md"],
  ["morocco", "ma"],
  ["namibia", "na"],
  ["nigeria", "ng"],
  ["romania", "ro"],
  ["senegal", "sn"],
  ["tunisia", "tn"],
  ["turkiye", "tr"],
  ["ukraine", "ua"],
  ["uruguay", "uy"],
  ["vietnam", "vn"],
  ["algeria", "dz"],
  ["albania", "al"],
  ["armenia", "am"],
  ["bahrain", "bh"],
  ["belarus", "by"],
  ["brazil", "br"],
  ["canada", "ca"],
  ["cyprus", "cy"],
  ["france", "fr"],
  ["greece", "gr"],
  ["guinea", "gn"],
  ["israel", "il"],
  ["jordan", "jo"],
  ["kuwait", "kw"],
  ["latvia", "lv"],
  ["malawi", "mw"],
  ["mexico", "mx"],
  ["norway", "no"],
  ["panama", "pa"],
  ["poland", "pl"],
  ["russia", "ru"],
  ["rwanda", "rw"],
  ["serbia", "rs"],
  ["sweden", "se"],
  ["taiwan", "tw"],
  ["turkey", "tr"],
  ["uganda", "ug"],
  ["zambia", "zm"],
  ["bosnia", "ba"],
  ["chile", "cl"],
  ["china", "cn"],
  ["egypt", "eg"],
  ["ghana", "gh"],
  ["haiti", "ht"],
  ["india", "in"],
  ["italy", "it"],
  ["japan", "jp"],
  ["kenya", "ke"],
  ["libya", "ly"],
  ["malta", "mt"],
  ["niger", "ne"],
  ["qatar", "qa"],
  ["spain", "es"],
  ["sudan", "sd"],
  ["syria", "sy"],
  ["wales", "gb-wls"],
  ["cuba", "cu"],
  ["iran", "ir"],
  ["iraq", "iq"],
  ["mali", "ml"],
  ["oman", "om"],
  ["peru", "pe"],
  ["togo", "tg"],
  ["usa", "us"],
];

const ESPN_LEAGUES: {
  id: string;
  label: string;
  sport: SportKey;
  url: string;
  matchMode?: "tokens";
  multiDay?: boolean;
}[] = [
  { id: "nfl", label: "NFL", sport: "nfl", url: "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard" },
  { id: "nba", label: "NBA", sport: "nba", url: "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard" },
  { id: "nhl", label: "NHL", sport: "nhl", url: "https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard" },
  { id: "mlb", label: "MLB", sport: "mlb", url: "https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard" },
  { id: "mls", label: "MLS", sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/scoreboard" },
  { id: "epl", label: "Premier League", sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard" },
  { id: "laliga", label: "La Liga", sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/esp.1/scoreboard" },
  { id: "bundesliga", label: "Bundesliga", sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/ger.1/scoreboard" },
  { id: "seriea", label: "Serie A", sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/ita.1/scoreboard" },
  { id: "ligue1", label: "Ligue 1", sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/fra.1/scoreboard" },
  { id: "ucl", label: "Champions League", sport: "soccer", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/uefa.champions/scoreboard" },
  { id: "ncaaf", label: "NCAAF", sport: "ncaa", url: "https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?groups=80&limit=200" },
  { id: "ncaaf", label: "NCAAF", sport: "ncaa", url: "https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?groups=81&limit=200" },
  { id: "ncaam", label: "NCAAM", sport: "ncaa", url: "https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?groups=50&limit=300" },
  { id: "ncaaw", label: "NCAAW", sport: "ncaa", url: "https://site.api.espn.com/apis/site/v2/sports/basketball/womens-college-basketball/scoreboard?groups=50&limit=300" },
  { id: "cmsoc", label: "NCAA Men's Soccer", sport: "ncaa", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/usa.ncaa.m.1/scoreboard" },
  { id: "cwsoc", label: "NCAA Women's Soccer", sport: "ncaa", url: "https://site.api.espn.com/apis/site/v2/sports/soccer/usa.ncaa.w.1/scoreboard" },
  { id: "wnba", label: "WNBA", sport: "wnba", url: "https://site.api.espn.com/apis/site/v2/sports/basketball/wnba/scoreboard" },
  { id: "f1", label: "Formula 1", sport: "motorsports", url: "https://site.api.espn.com/apis/site/v2/sports/racing/f1/scoreboard", matchMode: "tokens", multiDay: true },
  { id: "nascar", label: "NASCAR", sport: "motorsports", url: "https://site.api.espn.com/apis/site/v2/sports/racing/nascar-premier/scoreboard", matchMode: "tokens", multiDay: true },
  { id: "indycar", label: "IndyCar", sport: "motorsports", url: "https://site.api.espn.com/apis/site/v2/sports/racing/irl/scoreboard", matchMode: "tokens", multiDay: true },
  { id: "atp", label: "ATP Tennis", sport: "tennis", url: "https://site.api.espn.com/apis/site/v2/sports/tennis/atp/scoreboard", matchMode: "tokens", multiDay: true },
  { id: "wta", label: "WTA Tennis", sport: "tennis", url: "https://site.api.espn.com/apis/site/v2/sports/tennis/wta/scoreboard", matchMode: "tokens", multiDay: true },
  { id: "pga", label: "PGA Tour", sport: "golf", url: "https://site.api.espn.com/apis/site/v2/sports/golf/pga/scoreboard", matchMode: "tokens", multiDay: true },
  { id: "ufc", label: "UFC", sport: "ufc", url: "https://site.api.espn.com/apis/site/v2/sports/mma/ufc/scoreboard", matchMode: "tokens", multiDay: true },
];

const ESPN_TOKEN_LEAGUES = ESPN_LEAGUES.filter((l) => l.matchMode === "tokens");
const ESPN_SUPPLEMENT_LEAGUES = ESPN_LEAGUES.filter(
  (l) => l.matchMode === "tokens" || l.id === "ncaam" || l.id === "ncaaw",
);

const NON_LIVE_CATEGORY_RE =
  /(?:^|[\s|:/(\-])(replays?|24\/7|originals?|store|vod|movies?|series|premiere)(?:$|[\s|:)\-])/i;

function isNonLiveCategory(name: string): boolean {
  return NON_LIVE_CATEGORY_RE.test(name);
}

const PLACEHOLDER_NUMBER_RE =
  /^[a-z0-9+&./\-|: ]{1,28}\s+\d{1,4}(\s+(us|uk|ca|de|mx|es|fr|it|au|br|pt|nl|eu|int|hd|fhd|4k|sd|uhd|raw|backup|alt))*$/i;

const PLACEHOLDER_GENERIC_RE =
  /^(ufc\s+int|tennis\s+ch|no\s+event|no\s+game|offline|standby|coming\s+soon|tbd|blank|test)(\s*\d*)?$/i;

const PLACEHOLDER_SUFFIX_RE =
  /(?:^|[:|\-\u2013\u2014]\s*)(no\s+event|no\s+game|no\s+match|no\s+live\s+event|no\s+events?\s+scheduled|offline|standby|coming\s+soon|to\s+be\s+announced|tba|tbd|blank(?:\s+channel)?|currently\s+offline|off\s+air)(?:\s*\d*|\s*!*)?$/i;

const MINOR_SINGLE_SLOT_RE =
  /^(\((ahl|ohl|whl|qmjhl|echl)\)|ohl\s+|qmjhl\s+|whl\s+|ahl\s+)/i;

const NON_LIVE_CUES = [
  "replay",
  "rebroadcast",
  "classic",
  "game in an hour",
  "nba today",
  "highlights only",
  "24/7",
  "fantasy focus",
  "gameday morning",
  "sunday nfl countdown",
  "countdown presented by",
  "pregame show",
  "postgame show",
  "weigh-in",
  "press conf",
  "open workout",
  "multiview",
  "multi-view",
  "multi view",
  "tailgate",
  "kickoff show",
  "ceremonial",
  "alternate angle",
  "all-22",
  "skycam",
  "command center",
  "layup lines",
  "shootaround",
];

const GENERIC_EVENT_WORDS = new Set([
  "round",
  "final",
  "world",
  "series",
  "championship",
  "formula",
  "grand",
  "prix",
  "event",
  "practice",
  "qualifying",
  "sprint",
  "tournament",
  "classic",
  "open",
  "paris",
  "london",
  "miami",
  "masters",
  "women",
  "mens",
  "womens",
  "cup",
  "match",
  "fight",
  "night",
  "main",
  "card",
]);

const MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

let memLineup: { key: string; storedAt: number; value: LineupResult } | null = null;
let memEspn: { storedAt: number; value: EspnGame[] } | null = null;
let memEspnTokens: { storedAt: number; value: EspnGame[] } | null = null;
let memTeams: { storedAt: number; value: TeamLogoEntry[] } | null = null;

function fnv1aHex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function readKvJson<T>(key: string, ttlMs: number, nowMs: number): T | null {
  try {
    const kv = (ether as any)?.kv;
    if (!kv || typeof kv.get !== "function") return null;
    const raw = kv.get(key);
    if (!raw || typeof raw !== "string") return null;
    const parsed = JSON.parse(raw) as { storedAt?: number; value?: T };
    if (typeof parsed?.storedAt !== "number" || !("value" in parsed)) return null;
    if (nowMs - parsed.storedAt > ttlMs || nowMs < parsed.storedAt) return null;
    return parsed.value as T;
  } catch {
    return null;
  }
}

function readKvJsonStale<T>(key: string, maxAgeMs: number, nowMs: number): T | null {
  return readKvJson<T>(key, maxAgeMs, nowMs);
}

function writeKvJson(key: string, value: unknown, nowMs: number): void {
  try {
    const kv = (ether as any)?.kv;
    if (!kv || typeof kv.put !== "function") return;
    const payload = JSON.stringify({ storedAt: nowMs, value });
    if (payload.length <= MAX_KV_BYTES) {
      kv.put(key, payload);
    }
  } catch {
    // KV quota or unavailable host binding must never break playback/guide paths.
  }
}

function extractSettingString(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.value === "string") return obj.value.trim();
    if (typeof obj.key === "string") return obj.key.trim();
  }
  return "";
}

function normalizeFilterMode(raw: string): "espn_only" | "espn_and_timestamped" | "active_events" {
  const low = raw.trim().toLowerCase();
  if (low === "espn_only" || low === "espn scoreboard only" || low === "espn today only" || low === "espn") {
    return "espn_only";
  }
  if (low === "espn_and_timestamped" || low === "espn + today's timestamped") {
    return "espn_and_timestamped";
  }
  return "active_events";
}

function normalizeMarketScope(raw: string): MarketScope {
  const low = raw.trim().toLowerCase();
  if (low === "top6") return "top6";
  if (low === "na_uk") return "na_uk";
  return "all";
}

function normalizeEventDedupeMode(raw: string): EventDedupeMode {
  const low = raw.trim().toLowerCase();
  if (low === "cross_source") return "cross_source";
  return "merge_all";
}

const NON_TOP6_GROUP_RE =
  /(?:^|[\s|:/(\-])(?:au|aus|australia|nz|new\s*zealand|kayo|stan\s*sport|optus|jp|japan|kr|korea|in|india|pakistan|br|brazil|mx|mexico|ar|argentina|latam|latin|be|belgium|nl|netherlands|pt|portugal|tr|turkey|gr|greece|dk|denmark|no|norway|se|sweden|fi|finland|pl|poland|ro|romania|ru|russia|za|south\s*africa|africa|dstv|supersports?|astro|now\s*hk|hub\s*sports|starhub|setanta|viaplay|vg\+|tv2\s*play|arabic|mena|ssc)(?:$|[\s|:)\-])/i;

const EU_CONT_GROUP_RE =
  /(?:^|[\s|:/(\-])(?:es|esp|espa[nñ]a|spain|de|ger|germany|fr|fra|france|it|ita|italy|la\s*liga|bundesliga|serie\s*a|ligue\s*1)(?:$|[\s|:)\-])/i;

function isGroupInMarketScope(groupName: string, marketScope: MarketScope): boolean {
  if (marketScope === "all") return true;
  if (NON_TOP6_GROUP_RE.test(groupName)) return false;
  if (marketScope === "na_uk" && EU_CONT_GROUP_RE.test(groupName)) return false;
  return true;
}

const NA_UK_LEAGUE_IDS = new Set([
  "nfl", "nba", "nhl", "mlb", "mls", "wnba", "nwsl", "usl", "cfl", "ahl", "ohl", "whl", "qmjhl",
  "nascar", "indycar", "pga", "lpga",
  "ncaaf", "ncaam", "ncaab", "ncaaw", "cmsoc", "cwsoc", "ncaa-volleyball", "ncaa-womens-volleyball",
  "ufc", "mma", "bellator", "pfl", "boxing", "wwe", "aew",
  "epl", "premier-league", "eng.1", "eng.2", "eng.3", "eng.4", "eng.fa", "eng.league_cup",
  "championship", "efl-championship", "efl-cup", "fa-cup", "league-one", "league-two",
  "womens-super-league", "wsl", "scottish-premiership", "sco.1",
  "premiership-rugby", "six-nations", "snooker", "darts", "pdc",
  "f1", "formula-1", "motogp", "atp", "wta", "davis-cup", "ryder-cup", "liv-golf",
  "world-cup", "fifa-world-cup", "olympics",
]);

const EU4_LEAGUE_IDS = new Set([
  "laliga", "la-liga", "esp.1", "esp.2", "segunda-division", "copa-del-rey", "liga-acb",
  "bundesliga", "ger.1", "ger.2", "2-bundesliga", "dfb-pokal",
  "ligue1", "ligue-1", "fra.1", "fra.2", "coupe-de-france", "top-14",
  "seriea", "serie-a", "ita.1", "ita.2", "coppa-italia",
  "ucl", "uefa-champions-league", "champions-league", "uel", "europa-league", "uecl", "conference-league",
  "uefa-nations-league", "euro",
]);

function isGameInMarketScope(game: EspnGame, marketScope: MarketScope): boolean {
  if (marketScope === "all") return true;
  const lid = game.leagueId.trim().toLowerCase();
  if (lid.startsWith("ncaa") || /^(?:big-ten|big-12|big-east|sec-|acc-|pac-12|college-)/.test(lid)) {
    return true;
  }
  if (NA_UK_LEAGUE_IDS.has(lid)) return true;
  if (marketScope === "top6" && EU4_LEAGUE_IDS.has(lid)) return true;
  return false;
}

const NON_TOP6_TITLE_RE =
  /\b(?:nbl|afl|nrl|a-league|j1\s*league|j2\s*league|k-league|super\s*rugby|tbnz|sydney|melbourne|aest|aedt|nzst|nzdt|eredivisie|jupiler|belgian\s+pro|liga\s+portugal|primeira\s+liga|super\s*lig|s[uü]per\s*lig|greek\s+super|liga\s+mx|brasileir[aã]o|saudi\s+pro|cricket\s+international|ipl|bbl|psl)\b/i;

function isFeedInMarketScope(feed: ParsedFeed, espn: EspnGame | null, marketScope: MarketScope): boolean {
  if (marketScope === "all") return true;
  if (!isGroupInMarketScope(feed.groupTitle, marketScope)) return false;
  if (espn !== null) return isGameInMarketScope(espn, marketScope);
  if (NON_TOP6_TITLE_RE.test(`${feed.rawTitle} ${feed.cleanTitle}`)) return false;
  return true;
}

function normalizeEventDedupeKey(feed: ParsedFeed): string {
  let s = (feed.cleanTitle || feed.rawTitle).trim();
  s = s.replace(
    /^(?:dazn(?:\s+(?:us|uk|ca|es|de|fr|it))?|disney\+\s*events?|espn\+?|sportsnet\+?|paramount\+?|peacock|stan\s+sport|kayo(?:\s+events?)?|max\s+sports?|mw\+?|trillertv|ppv|(?:live\s+)?event)\s*\d*\s*[:|\-\u2013\u2014]\s*/i,
    "",
  );
  s = s.replace(
    /^\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*(?:et|est|edt|ct|cst|cdt|mt|mst|mdt|pt|pst|pdt|uk|gmt|bst|utc))?\b\s*[-:|\u2013\u2014]?\s*/i,
    "",
  );
  s = s.replace(/\s*@\s*(?:\d{1,2}\s+)?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}.*$/i, "");
  s = s.replace(/\s*\(\d{4}-\d{2}-\d{2}[^)]*\)\s*$/i, "");
  s = s.replace(/\b(?:2160p|4k|uhd|1080p|fhd|full\s*hd|720p|hd|480p|360p|sd|60fps|50fps|hevc|h\.?265|raw|backup|alt)\b/gi, " ");
  const norm = normalizeForMatch(s).trim();
  return norm || feed.cleanTitle.toLowerCase();
}

function getSetting(req: Request, key: string, fallback = ""): string {
  const fromReq = extractSettingString(req.settings?.[key]);
  if (fromReq) return fromReq;

  const fn = (ether as any)?.settings?.get;
  if (typeof fn === "function") {
    try {
      const byKey = extractSettingString(fn(key));
      if (byKey) return byKey;
    } catch {
      // Some hosts require 0-arg get().
    }
    try {
      const all = fn();
      if (all && typeof all === "object") {
        const val = extractSettingString((all as Record<string, unknown>)[key]);
        if (val) return val;
      }
      if (typeof all === "string" && all.trim().startsWith("{")) {
        const parsed = JSON.parse(all);
        const val = extractSettingString(parsed?.[key]);
        if (val) return val;
      }
    } catch {
      // Ignore missing settings binding.
    }
  }
  return fallback;
}

function parseRawListValue(raw: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          items = parsed;
        } else {
          items = trimmed.split(/\r?\n/);
        }
      } catch {
        items = trimmed.split(/\r?\n/);
      }
    } else {
      items = trimmed.split(/\r?\n/);
    }
  } else {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of items) {
    if (typeof entry !== "string") continue;
    const clean = entry.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function getRawListSetting(req: Request, key: string): string[] {
  if (req.settings && key in req.settings) {
    return parseRawListValue(req.settings[key]);
  }
  return parseRawListValue(readRawSetting(req, key));
}

const ADULT_GROUP_RE =
  /(?:^|[\s|:/(\-])(?:adult|adults|xxx|18\+|porn|erotic|nsfw|onlyfans)(?:$|[\s|:)\-])/i;

function isAdultGroup(name: string): boolean {
  return Boolean(name && ADULT_GROUP_RE.test(name));
}

function readRawSetting(req: Request, key: string): unknown {
  if (req.settings && key in req.settings) {
    return req.settings[key];
  }
  try {
    const fn = (ether as any)?.settings?.get;
    if (typeof fn === "function") {
      const all = fn();
      if (all && typeof all === "object" && key in (all as Record<string, unknown>)) {
        return (all as Record<string, unknown>)[key];
      }
      if (typeof all === "string" && all.trim().startsWith("{")) {
        const parsed = JSON.parse(all);
        if (parsed && typeof parsed === "object" && key in parsed) {
          return parsed[key];
        }
      }
      const byKey = fn(key);
      if (byKey !== undefined && byKey !== null) {
        return byKey;
      }
    }
  } catch {
    // Ignore missing settings binding.
  }
  return undefined;
}

function getClampedNumberSetting(req: Request, key: string, fallback: number, minVal: number, maxVal: number): number {
  const raw = readRawSetting(req, key);
  const n = typeof raw === "number" ? raw : parseFloat(String(raw ?? "").trim());
  if (!Number.isFinite(n)) return fallback;
  return Math.min(maxVal, Math.max(minVal, n));
}

function getBoolSetting(req: Request, key: string, fallback = false): boolean {
  const val = readRawSetting(req, key);
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const low = val.trim().toLowerCase();
    if (low === "true" || low === "1" || low === "yes") return true;
    if (low === "false" || low === "0" || low === "no") return false;
  }
  return fallback;
}

function getStringArraySetting(req: Request, key: string): string[] {
  const val = readRawSetting(req, key);
  let items: unknown[] = [];
  if (Array.isArray(val)) {
    items = val;
  } else if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        items = [trimmed];
      }
    } else {
      items = trimmed.split(/\r?\n/);
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    if (typeof it !== "string") continue;
    const norm = it.trim().toLowerCase();
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function matchWildcard(text: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === text[ti]) {
      ti++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi++;
      matchIdx = ti;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") {
    pi++;
  }
  return pi === pattern.length;
}

function compileGroupMatcher(patterns: string[]): (groupTitle: string) => boolean {
  if (patterns.length === 0) return () => false;
  const exact = new Set<string>();
  const globs: string[] = [];
  for (const p of patterns) {
    const low = p.trim().toLowerCase();
    if (!low) continue;
    if (low.includes("*")) {
      globs.push(low.replace(/\*+/g, "*"));
    } else {
      exact.add(low);
    }
  }
  return (groupTitle: string): boolean => {
    const gl = groupTitle.trim().toLowerCase();
    if (!gl) return false;
    if (exact.has(gl)) return true;
    for (let i = 0; i < globs.length; i++) {
      if (matchWildcard(gl, globs[i])) return true;
    }
    return false;
  };
}

function matchesGroupPattern(groupTitle: string, patterns: string[]): boolean {
  return compileGroupMatcher(patterns)(groupTitle);
}

function mapTickarrSport(sportSlug: string, leagueSlug: string): SportKey {
  const s = sportSlug.toLowerCase();
  const l = leagueSlug.toLowerCase();
  if (l.includes("wnba")) return "wnba";
  if (l.includes("ncaa")) return "ncaa";
  if (s === "basketball") return "nba";
  if (s === "football") return "nfl";
  if (s === "hockey" || s === "ice-hockey") return "nhl";
  if (s === "baseball") return "mlb";
  if (s === "soccer") return "soccer";
  if (s === "boxing") return "boxing";
  if (s === "mma") return "ufc";
  if (s === "racing") return "motorsports";
  if (s === "tennis") return "tennis";
  if (s === "golf") return "golf";
  return "other";
}

const TEAM_NICKNAME_ALIASES: Record<string, string[]> = {
  timberwolves: ["wolves"],
  mavericks: ["mavs"],
  cavaliers: ["cavs"],
  "76ers": ["sixers"],
  "trail blazers": ["blazers"],
  "blue jackets": ["jackets"],
  "golden knights": ["knights"],
  buccaneers: ["bucs"],
  patriots: ["pats"],
  jaguars: ["jags"],
};

function buildTeamKeys(...rawValues: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushKey = (key: string) => {
    const clean = key.trim().toLowerCase();
    if (clean.length >= 3 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  const add = (raw: string) => {
    const lower = String(raw || "").trim().toLowerCase();
    if (lower.length < 3) return;
    pushKey(lower);
    if (/\bst$/.test(lower)) {
      pushKey(lower.replace(/\bst$/, "state"));
    } else if (/\bstate$/.test(lower)) {
      pushKey(lower.replace(/\bstate$/, "st"));
    }
    const directAliases = TEAM_NICKNAME_ALIASES[lower];
    if (directAliases) {
      for (const alias of directAliases) pushKey(alias);
    }
    for (const [canonical, aliases] of Object.entries(TEAM_NICKNAME_ALIASES)) {
      if (lower.endsWith(" " + canonical)) {
        for (const alias of aliases) pushKey(alias);
      }
    }
  };
  for (const v of rawValues) add(v);
  if (rawValues.length >= 2) {
    const full = String(rawValues[0] || "").trim().toLowerCase();
    const short = String(rawValues[1] || "").trim().toLowerCase();
    if (full && short && full !== short && full.endsWith(" " + short)) {
      add(full.slice(0, -(short.length + 1)).trim());
    }
  }
  return out;
}

function applyGameLifecycleTracking(games: EspnGame[], nowMs: number): void {
  const LIFE_TTL_MS = 24 * 3600 * 1000;
  const rawSeen = readKvJsonStale<Record<string, number>>("seen_live_v1", LIFE_TTL_MS, nowMs) || {};
  const rawEnded = readKvJsonStale<Record<string, number>>("ended_games_v1", LIFE_TTL_MS, nowMs) || {};
  const seenLive: Record<string, number> = {};
  const ended: Record<string, number> = {};
  let seenChanged = false;
  let endedChanged = false;

  for (const [k, v] of Object.entries(rawSeen)) {
    if (typeof v === "number" && Number.isFinite(v) && nowMs - v < LIFE_TTL_MS && v <= nowMs + 60_000) {
      seenLive[k] = v;
    } else {
      seenChanged = true;
    }
  }
  for (const [k, v] of Object.entries(rawEnded)) {
    if (typeof v === "number" && Number.isFinite(v) && nowMs - v < LIFE_TTL_MS && v <= nowMs + 60_000) {
      ended[k] = v;
    } else {
      endedChanged = true;
    }
  }

  for (const g of games) {
    if (g.isLive || g.state === "in" || g.state === "delayed") {
      if (!seenLive[g.id] || nowMs - seenLive[g.id] > 60_000) {
        seenLive[g.id] = nowMs;
        seenChanged = true;
      }
    } else if (g.state === "post") {
      if (typeof ended[g.id] === "number") {
        g.endedAtMs = ended[g.id];
      } else if (typeof seenLive[g.id] === "number") {
        ended[g.id] = nowMs;
        g.endedAtMs = nowMs;
        endedChanged = true;
      } else {
        const est = Math.min(nowMs, g.startMs + eventDurationMs(g.sport));
        ended[g.id] = est;
        g.endedAtMs = est;
        endedChanged = true;
      }
    }
  }

  if (seenChanged) writeKvJson("seen_live_v1", seenLive, nowMs);
  if (endedChanged) writeKvJson("ended_games_v1", ended, nowMs);
}

let memTickarr: { storedAt: number; value: EspnGame[] } | null = null;

function loadTickarrGames(
  nowMs: number,
  existingEspnIds: Set<string>,
  bypassCache: boolean,
): EspnGame[] {
  const key = "tickarr_all_v4";
  if (!bypassCache) {
    if (memTickarr && nowMs - memTickarr.storedAt < TICKARR_TTL_MS) {
      return memTickarr.value.filter((g) => !existingEspnIds.has(g.id));
    }
    const hot = readKvJson<EspnGame[]>(key, TICKARR_TTL_MS, nowMs);
    if (hot) {
      memTickarr = { storedAt: nowMs, value: hot };
      return hot.filter((g) => !existingEspnIds.has(g.id));
    }
  }
  try {
    const response = ether.http.fetch({
      url: "https://api.tickarr.com/v1/schedule.json",
      headers: { "User-Agent": "Mozilla/5.0" },
      timeoutMs: 4000,
    });
    if (response.status !== 200 || !response.body) throw new Error("Tickarr unavailable");
    const data = JSON.parse(response.body);
    const events = Array.isArray(data?.events) ? data.events : [];
    const games: EspnGame[] = [];
    for (const e of events) {
      const rawStatus = String(e?.status || "").toLowerCase();
      const shortDetail = String(e?.status_detail || "").trim();
      if (/cancel|postpon/i.test(rawStatus) || /^(?:postponed|canceled|cancelled)\b/i.test(shortDetail)) continue;
      const startMs = parseIsoMs(String(e?.start_time_utc || ""));
      if (!Number.isFinite(startMs)) continue;

      const homeName = String(e?.home_team_name || "").trim();
      const awayName = String(e?.away_team_name || "").trim();
      const eventTitle = String(e?.name || e?.title || e?.event_name || "").trim();
      const isTeamMatchup = Boolean(homeName && awayName);
      if (!isTeamMatchup && !eventTitle) continue;
      if (isTeamMatchup && (/^en\s+espa[nñ]ol/i.test(homeName) || /^en\s+espa[nñ]ol/i.test(awayName))) continue;
      if (!isTeamMatchup && /^en\s+espa[nñ]ol/i.test(eventTitle)) continue;

      const espnId = String(e?.espn_event_id || "").trim();
      const rawAwayScore = e?.away_score;
      const rawHomeScore = e?.home_score;
      const awayScore =
        rawAwayScore !== null && rawAwayScore !== undefined && String(rawAwayScore).trim() !== ""
          ? String(rawAwayScore).trim()
          : undefined;
      const homeScore =
        rawHomeScore !== null && rawHomeScore !== undefined && String(rawHomeScore).trim() !== ""
          ? String(rawHomeScore).trim()
          : undefined;

      const isFinal =
        rawStatus === "final" ||
        rawStatus === "completed" ||
        rawStatus === "complete" ||
        rawStatus === "post" ||
        /^(?:final|ft|aet|full\s*time|completed|ended)\b/i.test(shortDetail);
      const isWatchFeed =
        String(e?.ingest_source || "").toLowerCase().includes("watch") || espnId.startsWith("watch:");
      const statusIsLive =
        !isFinal &&
        (rawStatus === "in_progress" || rawStatus === "live" || rawStatus === "in" || rawStatus === "halftime");
      const detailIsLive =
        !isFinal &&
        startMs <= nowMs + 30 * 60 * 1000 &&
        startMs >= nowMs - 6 * 3600 * 1000 &&
        /^(?:halftime|ht|in\s+progress|live|end\s+of\s+\d|q[1-4]\b|\d+(?:st|nd|rd|th)\b|\d+['+])/i.test(shortDetail);
      const statusIsDelayed = !isFinal && rawStatus === "delayed";

      let tickarrLive = false;
      if (isFinal) {
        if (startMs < nowMs - 8 * 3600 * 1000 || startMs > nowMs) continue;
        tickarrLive = false;
      } else if (isWatchFeed && !shortDetail && !awayScore && !homeScore) {
        if (startMs < nowMs - 3.5 * 3600 * 1000 || startMs > nowMs + 18 * 3600 * 1000) continue;
        tickarrLive = statusIsLive && startMs <= nowMs && startMs >= nowMs - 3.5 * 3600 * 1000;
      } else {
        tickarrLive = statusIsLive || detailIsLive || statusIsDelayed;
        if (!tickarrLive) {
          if (startMs < nowMs - 4 * 3600 * 1000 || startMs > nowMs + 18 * 3600 * 1000) continue;
        } else if (startMs < nowMs - 8 * 3600 * 1000 || startMs > nowMs + 18 * 3600 * 1000) {
          continue;
        }
      }

      const id = espnId || `tickarr_${String(e?.id ?? games.length)}`;
      const leagueLabel = String(e?.league_name || e?.sport_slug || "Live Event").trim();
      const leagueId = String(e?.league_slug || e?.sport_slug || "tickarr").toLowerCase();
      const sport = mapTickarrSport(String(e?.sport_slug || ""), leagueId);

      const mkTeam = (name: string, shortName: string, abbr: string, logo: string): EspnTeamInfo => ({
        displayName: name,
        shortDisplayName: shortName || name,
        name,
        location: "",
        abbreviation: abbr,
        logo,
        keys: buildTeamKeys(name, shortName || name, name, "", abbr),
      });

      const homeLogo = String(e?.home_team_logo_url || "").trim();
      const awayLogo = String(e?.away_team_logo_url || "").trim();
      const home = isTeamMatchup
        ? mkTeam(homeName, String(e?.home_team_short_name || ""), String(e?.home_team_abbr || ""), homeLogo)
        : null;
      const away = isTeamMatchup
        ? mkTeam(awayName, String(e?.away_team_short_name || ""), String(e?.away_team_abbr || ""), awayLogo)
        : null;

      const broadcasts: string[] = [];
      const bSeen = new Set<string>();
      const addBroadcast = (rawName: unknown) => {
        const clean = String(rawName || "").trim();
        if (!clean) return;
        const low = clean.toLowerCase();
        if (!bSeen.has(low)) {
          bSeen.add(low);
          broadcasts.push(clean);
        }
      };
      if (Array.isArray(e?.broadcast_networks)) {
        for (const b of e.broadcast_networks) {
          addBroadcast(b?.name || b?.code);
        }
      }
      if (typeof e?.broadcast === "string" && e.broadcast.trim()) {
        for (const part of e.broadcast.split(/[,/]/)) {
          addBroadcast(part);
        }
      }

      const scorePart =
        tickarrLive && isTeamMatchup && away && home && awayScore !== undefined && homeScore !== undefined
          ? `${away.shortDisplayName} ${awayScore} – ${homeScore} ${home.shortDisplayName}`
          : "";
      const statusDetail =
        [shortDetail, scorePart].filter(Boolean).join(" · ") || (tickarrLive ? "Live" : isFinal ? "Final" : "");
      const state: "pre" | "in" | "delayed" | "post" = isFinal
        ? "post"
        : statusIsDelayed
          ? "delayed"
          : tickarrLive
            ? "in"
            : "pre";

      const eventTokens: string[] = [];
      if (!isTeamMatchup) {
        const tokSeen = new Set<string>();
        const words = eventTitle
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .split(/\s+/);
        for (const w of words) {
          if (w.length >= 5 && !GENERIC_EVENT_WORDS.has(w) && !tokSeen.has(w)) {
            tokSeen.add(w);
            eventTokens.push(w);
          }
        }
        if (eventTokens.length === 0) continue;
      }

      games.push({
        id,
        leagueId,
        leagueLabel,
        sport,
        name: isTeamMatchup ? `${awayName} vs. ${homeName}` : eventTitle,
        startMs,
        venue: String(e?.venue_name || e?.venue || "").trim(),
        broadcasts,
        home,
        away,
        tokens: eventTokens,
        logo: homeLogo || awayLogo || SPORT_LOGOS[sport],
        isLive: tickarrLive,
        statusDetail,
        state,
        shortDetail: shortDetail || (tickarrLive ? "Live" : isFinal ? "Final" : ""),
        awayScore: isTeamMatchup ? awayScore : undefined,
        homeScore: isTeamMatchup ? homeScore : undefined,
      });
    }
    applyGameLifecycleTracking(games, nowMs);
    memTickarr = { storedAt: nowMs, value: games };
    writeKvJson(key, games, nowMs);
    return games.filter((g) => !existingEspnIds.has(g.id));
  } catch {
    const stale = readKvJsonStale<EspnGame[]>(key, 7200000, nowMs) || [];
    return stale.filter((g) => !existingEspnIds.has(g.id));
  }
}

function sortDiscoveredGroups(
  groups: string[],
  selectedGroups: string[],
): string[] {
  const matcher = selectedGroups.length > 0 ? compileGroupMatcher(selectedGroups) : null;
  const byLower = new Map<string, { name: string; low: string; rank: number }>();
  for (const g of groups) {
    const trimmed = g.trim();
    if (!trimmed) continue;
    const low = trimmed.toLowerCase();
    if (!byLower.has(low)) {
      byLower.set(low, {
        name: trimmed,
        low,
        rank: matcher && matcher(trimmed) ? 0 : 1,
      });
    }
  }
  return Array.from(byLower.values())
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.low < b.low ? -1 : a.low > b.low ? 1 : 0;
    })
    .slice(0, 2000)
    .map((x) => x.name);
}

function getSecret(req: Request, key: string): string {
  try {
    const fn = ether?.secret?.get;
    if (typeof fn === "function") {
      const val = fn(key);
      if (typeof val === "string" && val.trim()) return val.trim();
    }
  } catch {
    // Ether throws unavailable when a secret has not been saved yet.
  }
  const fromReq = req.settings?.[key];
  if (typeof fromReq === "string" && fromReq.trim()) return fromReq.trim();
  return "";
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function sanitizeUrlForError(url: string): string {
  return url
    .replace(/(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, "$1***:***@")
    .replace(/([?&](?:password|pass|token|api_?key|key|secret|username|user)=)[^&\s]*/gi, "$1***")
    .replace(/(\/(?:live|movie|series|timeshift)\/[^/\s]+\/)[^/\s]+(\/)/gi, "$1***$2");
}

function sanitizeErrorText(err: unknown): string {
  return sanitizeUrlForError(String(err ?? "")).replace(
    /(https?:\/\/[^|\s]+)\|([^|\s]+)\|([^|\s]+)/gi,
    "$1|***|***",
  );
}

function fetchText(url: string, timeoutMs?: number): string {
  const res = ether.http.fetch({
    url,
    timeoutMs,
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status} from ${sanitizeUrlForError(url)}`);
  }
  return res.body || "";
}

function fetchManyTexts(urls: string[], timeoutMs?: number): (string | null)[] {
  const reqs: FetchRequest[] = urls.map((url) => ({
    timeoutMs,
    url,
    headers: { "User-Agent": "Mozilla/5.0" },
  }));
  if (typeof ether.http.fetchMany === "function") {
    try {
      const batch = ether.http.fetchMany(reqs, { concurrency: 6 });
      return batch.map((item) => {
        if (!item || "error" in item) return null;
        if (item.status < 200 || item.status >= 300) return null;
        return item.body || "";
      });
    } catch {
      // Fall back to sequential fetch below.
    }
  }
  if (timeoutMs) return urls.map(() => null);
  return urls.map((url) => {
    try {
      return fetchText(url);
    } catch {
      return null;
    }
  });
}

function parseIsoMs(dateStr: string): number {
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/.test(dateStr)
    ? dateStr.replace(/Z$/, ":00Z")
    : dateStr;
  return Date.parse(normalized);
}

function nthWeekdayOfMonth(year: number, mon: number, weekday: number, n: number): number {
  const firstDow = new Date(Date.UTC(year, mon, 1)).getUTCDay();
  const offset = (weekday - firstDow + 7) % 7;
  return 1 + offset + (n - 1) * 7;
}

function lastWeekdayOfMonth(year: number, mon: number, weekday: number): number {
  const lastDay = new Date(Date.UTC(year, mon + 1, 0)).getUTCDate();
  const lastDow = new Date(Date.UTC(year, mon, lastDay)).getUTCDay();
  return lastDay - ((lastDow - weekday + 7) % 7);
}

function tzOffsetHoursFromLabel(tz: string, year: number, mon: number, day: number): number {
  const upper = tz.toUpperCase();
  if (upper === "EDT") return 4;
  if (upper === "EST") return 5;
  if (upper === "CDT") return 5;
  if (upper === "CST") return 6;
  if (upper === "MDT") return 6;
  if (upper === "MST") return 7;
  if (upper === "PDT") return 7;
  if (upper === "PST") return 8;
  if (upper === "UTC" || upper === "GMT") return 0;
  if (upper === "BST" || upper === "CET") return -1;
  if (upper === "CEST") return -2;
  if (upper === "AEST") return -10;
  if (upper === "AEDT") return -11;
  if (upper === "NZST") return -12;
  if (upper === "NZDT") return -13;
  if (upper === "SYDNEY" || upper === "MELBOURNE") {
    // Australia DST: first Sunday in October to first Sunday in April.
    const octStart = nthWeekdayOfMonth(year, 9, 0, 1);
    const aprEnd = nthWeekdayOfMonth(year, 3, 0, 1);
    const isAuDst = mon > 9 || (mon === 9 && day >= octStart) || mon < 3 || (mon === 3 && day < aprEnd);
    return isAuDst ? -11 : -10;
  }

  // US DST: second Sunday in March to first Sunday in November.
  const marStart = nthWeekdayOfMonth(year, 2, 0, 2);
  const novEnd = nthWeekdayOfMonth(year, 10, 0, 1);
  const isUsDst = (mon > 2 && mon < 10) || (mon === 2 && day >= marStart) || (mon === 10 && day < novEnd);
  if (upper === "ET") return isUsDst ? 4 : 5;
  if (upper === "CT") return isUsDst ? 5 : 6;
  if (upper === "MT") return isUsDst ? 6 : 7;
  if (upper === "PT") return isUsDst ? 7 : 8;

  if (upper === "UK" || upper === "LONDON") {
    // UK DST (BST): last Sunday in March to last Sunday in October.
    const ukStart = lastWeekdayOfMonth(year, 2, 0);
    const ukEnd = lastWeekdayOfMonth(year, 9, 0);
    const isUkDst = (mon > 2 && mon < 9) || (mon === 2 && day >= ukStart) || (mon === 9 && day < ukEnd);
    return isUkDst ? -1 : 0;
  }
  return 0;
}

function resolveYearUtc(
  mon: number,
  day: number,
  hour: number,
  min: number,
  tz: string,
  nowMs: number,
): number | null {
  let year = new Date(nowMs).getUTCFullYear();
  let ms = Date.UTC(year, mon, day, hour + tzOffsetHoursFromLabel(tz, year, mon, day), min, 0);
  if (!Number.isFinite(ms)) return null;
  if (ms - nowMs > 180 * 86400000) {
    year -= 1;
    ms = Date.UTC(year, mon, day, hour + tzOffsetHoursFromLabel(tz, year, mon, day), min, 0);
  } else if (nowMs - ms > 180 * 86400000) {
    year += 1;
    ms = Date.UTC(year, mon, day, hour + tzOffsetHoursFromLabel(tz, year, mon, day), min, 0);
  }
  return Number.isFinite(ms) ? ms : null;
}

const TS_ISO_RE = /\b(\d{4})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?\b/i;
const TS_MON_PAT = "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const TS_AMPM_TZ_PAT = "(ET|EST|EDT|CT|CST|CDT|MT|MST|MDT|PT|PST|PDT|UTC|GMT|UK|BST|LONDON|CET|CEST|AEST|AEDT|SYDNEY|MELBOURNE|NZST|NZDT)";
const TS_H24_TZ_PAT = "(ET|EST|EDT|CT|CST|CDT|MT|MST|MDT|PT|PST|PDT|UTC|GMT|UK|BST|LONDON|CET|CEST|AEST|AEDT|SYDNEY|MELBOURNE|NZST|NZDT)";
const TS_MON_DAY_12_RE = new RegExp(`\\b${TS_MON_PAT}\\s+(\\d{1,2})(?:\\s*,)?\\s+(\\d{1,2}):(\\d{2})\\s*(AM|PM)(?:\\s*${TS_AMPM_TZ_PAT})?\\b`, "i");
const TS_DAY_MON_12_RE = new RegExp(`\\b(\\d{1,2})\\s+${TS_MON_PAT}\\s+(\\d{1,2}):(\\d{2})\\s*(AM|PM)(?:\\s*${TS_AMPM_TZ_PAT})?\\b`, "i");
const TS_DAY_MON_24_RE = new RegExp(`\\b(\\d{1,2})\\s+${TS_MON_PAT}(?:,?\\s+(\\d{4}))?\\s+(\\d{1,2}):(\\d{2})(?!\\s*(?:AM|PM)\\b)(?:\\s*${TS_H24_TZ_PAT})?\\b`, "i");
const TS_MON_DAY_24_RE = new RegExp(`\\b${TS_MON_PAT}\\s+(\\d{1,2})(?:,?\\s+(\\d{4}))?\\s+(\\d{1,2}):(\\d{2})(?!\\s*(?:AM|PM)\\b)(?:\\s*${TS_H24_TZ_PAT})?\\b`, "i");
const TS_TIME_24_RE = /\b([01]?\d|2[0-3]):([0-5]\d)\b(?!\s*(?:am|pm)\b)/i;
const TS_SLASH_DATE_RE = /\b(\d{1,2})\/(\d{1,2})\b/;
const TS_UK_HINT_RE = /\b(uk|epl|premier league|ligue\s*1|serie a|bundesliga|la liga|efl|eu|fr|de|nl|championship|premiership|clubber|gaa|spfl|scottish)\b/i;
const TS_SOLO_AMPM_RE = new RegExp(`(?:^|[\\s\\-:|/@])(\\d{1,2})(?::([0-5]\\d))?\\s*(am|pm)(?:\\s*${TS_AMPM_TZ_PAT})?\\b`, "i");
const TS_EVENT_CUE_RE = /\b(?:live\s+event|vs\.?|v\.?|prelims|main\s+card|fight)\b|\s@\s/i;

function hasExplicitCalendarDate(title: string): boolean {
  return (
    TS_ISO_RE.test(title) ||
    TS_MON_DAY_12_RE.test(title) ||
    TS_DAY_MON_12_RE.test(title) ||
    TS_DAY_MON_24_RE.test(title) ||
    TS_MON_DAY_24_RE.test(title) ||
    TS_SLASH_DATE_RE.test(title)
  );
}

function defaultTzForFeed(title: string, groupTitle: string): string {
  return TS_UK_HINT_RE.test(`${groupTitle} ${title}`) ? "UK" : "ET";
}

function parseTitleTimestampMs(title: string, nowMs: number, groupTitle = ""): number | null {
  const iso = title.match(TS_ISO_RE);
  if (iso) {
    const yr = parseInt(iso[1], 10);
    const mon = parseInt(iso[2], 10) - 1;
    const day = parseInt(iso[3], 10);
    const hr = parseInt(iso[4], 10);
    const min = parseInt(iso[5], 10);
    const sec = iso[6] ? parseInt(iso[6], 10) : 0;
    const tzSuffix = iso[7];
    if (tzSuffix) {
      const normalized = `${iso[1]}-${iso[2]}-${iso[3]}T${String(hr).padStart(2, "0")}:${iso[5]}:${String(sec).padStart(2, "0")}${tzSuffix.toUpperCase() === "Z" ? "Z" : tzSuffix.includes(":") ? tzSuffix : `${tzSuffix.slice(0, 3)}:${tzSuffix.slice(3)}`}`;
      const ms = Date.parse(normalized);
      if (Number.isFinite(ms)) return ms;
    } else {
      const tz = defaultTzForFeed(title, groupTitle);
      const ms = Date.UTC(yr, mon, day, hr + tzOffsetHoursFromLabel(tz, yr, mon, day), min, sec);
      if (Number.isFinite(ms)) return ms;
    }
  }

  const monDay12 = title.match(TS_MON_DAY_12_RE);
  if (monDay12) {
    const mon = MONTHS[monDay12[1].slice(0, 3).toLowerCase()];
    if (mon === undefined) return null;
    const day = parseInt(monDay12[2], 10);
    let hour = parseInt(monDay12[3], 10) % 12;
    if (monDay12[5].toUpperCase() === "PM") hour += 12;
    const min = parseInt(monDay12[4], 10);
    if (day < 1 || day > 31 || min < 0 || min > 59) return null;
    const tz = monDay12[6] || defaultTzForFeed(title, groupTitle);
    return resolveYearUtc(mon, day, hour, min, tz, nowMs);
  }

  const dayMon12 = title.match(TS_DAY_MON_12_RE);
  if (dayMon12) {
    const mon = MONTHS[dayMon12[2].slice(0, 3).toLowerCase()];
    if (mon === undefined) return null;
    const day = parseInt(dayMon12[1], 10);
    let hour = parseInt(dayMon12[3], 10) % 12;
    if (dayMon12[5].toUpperCase() === "PM") hour += 12;
    const min = parseInt(dayMon12[4], 10);
    if (day < 1 || day > 31 || min < 0 || min > 59) return null;
    const tz = dayMon12[6] || defaultTzForFeed(title, groupTitle);
    return resolveYearUtc(mon, day, hour, min, tz, nowMs);
  }

  const dayMon24 = title.match(TS_DAY_MON_24_RE);
  if (dayMon24) {
    const mon = MONTHS[dayMon24[2].slice(0, 3).toLowerCase()];
    if (mon === undefined) return null;
    const day = parseInt(dayMon24[1], 10);
    const hour = parseInt(dayMon24[4], 10);
    const min = parseInt(dayMon24[5], 10);
    if (day < 1 || day > 31 || hour < 0 || hour > 23 || min < 0 || min > 59) return null;
    const tz = dayMon24[6] || defaultTzForFeed(title, groupTitle);
    if (dayMon24[3]) {
      const yr = parseInt(dayMon24[3], 10);
      const ms = Date.UTC(yr, mon, day, hour + tzOffsetHoursFromLabel(tz, yr, mon, day), min, 0);
      return Number.isFinite(ms) ? ms : null;
    }
    return resolveYearUtc(mon, day, hour, min, tz, nowMs);
  }

  const monDay24 = title.match(TS_MON_DAY_24_RE);
  if (monDay24) {
    const mon = MONTHS[monDay24[1].slice(0, 3).toLowerCase()];
    if (mon === undefined) return null;
    const day = parseInt(monDay24[2], 10);
    const hour = parseInt(monDay24[4], 10);
    const min = parseInt(monDay24[5], 10);
    if (day < 1 || day > 31 || hour < 0 || hour > 23 || min < 0 || min > 59) return null;
    const tz = monDay24[6] || defaultTzForFeed(title, groupTitle);
    if (monDay24[3]) {
      const yr = parseInt(monDay24[3], 10);
      const ms = Date.UTC(yr, mon, day, hour + tzOffsetHoursFromLabel(tz, yr, mon, day), min, 0);
      return Number.isFinite(ms) ? ms : null;
    }
    return resolveYearUtc(mon, day, hour, min, tz, nowMs);
  }

  const time24 = title.match(TS_TIME_24_RE);
  const slashDate = title.match(TS_SLASH_DATE_RE);
  if (time24 && slashDate) {
    const p1 = parseInt(slashDate[1], 10);
    const p2 = parseInt(slashDate[2], 10);
    const ukStyle = TS_UK_HINT_RE.test(`${groupTitle} ${title}`) || p1 > 12;
    const day = ukStyle ? p1 : p2;
    const mon = (ukStyle ? p2 : p1) - 1;
    const hour = parseInt(time24[1], 10);
    const min = parseInt(time24[2], 10);
    if (mon >= 0 && mon <= 11 && day >= 1 && day <= 31) {
      return resolveYearUtc(mon, day, hour, min, defaultTzForFeed(title, groupTitle), nowMs);
    }
  }

  if (TS_EVENT_CUE_RE.test(title)) {
    const solo = title.match(TS_SOLO_AMPM_RE);
    if (solo) {
      const rawHr = parseInt(solo[1], 10);
      const min = solo[2] ? parseInt(solo[2], 10) : 0;
      if (rawHr >= 1 && rawHr <= 12 && min >= 0 && min <= 59) {
        let hour = rawHr % 12;
        if (solo[3].toLowerCase() === "pm") hour += 12;
        const nowDate = new Date(nowMs);
        const tzLabel = solo[4] ? solo[4].toUpperCase() : defaultTzForFeed(title, groupTitle);
        const tzOffsetHours = tzOffsetHoursFromLabel(
          tzLabel,
          nowDate.getUTCFullYear(),
          nowDate.getUTCMonth(),
          nowDate.getUTCDate(),
        );
        const etNowMs = nowMs - tzOffsetHours * 3600 * 1000;
        const etNow = new Date(etNowMs);
        let bestMs: number | null = null;
        let bestDiff = Number.POSITIVE_INFINITY;
        for (const dayShift of [-1, 0, 1]) {
          const cand = Date.UTC(
            etNow.getUTCFullYear(),
            etNow.getUTCMonth(),
            etNow.getUTCDate() + dayShift,
            hour + tzOffsetHours,
            min,
            0,
          );
          const diff = Math.abs(cand - nowMs);
          if (diff <= 16 * 3600 * 1000 && diff < bestDiff) {
            bestDiff = diff;
            bestMs = cand;
          }
        }
        if (bestMs !== null) return bestMs;
      }
    }
  }

  return null;
}

function detectPlatform(title: string, groupTitle: string): string {
  const combined = `${title} ${groupTitle}`.toLowerCase();
  if (combined.includes("peacock")) return "Peacock";
  if (combined.includes("prime video") || /\bamazon\b/.test(combined)) return "Prime Video";
  if (combined.includes("paramount")) return "Paramount+";
  if (/\bstan\b/.test(combined)) return "Stan Sport";
  if (combined.includes("dazn")) return "DAZN";
  if (combined.includes("espn+")) return "ESPN+";
  if (combined.includes("nba league pass") || /^nba\s*\|/i.test(title)) return "NBA League Pass";
  if (combined.includes("sunday ticket") || /^nfl\s*\|/i.test(title)) return "NFL Sunday Ticket";
  if (combined.includes("center ice") || combined.includes("nhl.tv") || /^nhl\s*\|/i.test(title)) {
    return "NHL Center Ice";
  }
  if (combined.includes("mlb.tv") || /^mlb\s*\|/i.test(title)) return "MLB.tv";
  if (combined.includes("ufc") || combined.includes("fight pass")) return "UFC Fight Pass";
  if (combined.includes("flohockey")) return "FloHockey";
  if (combined.includes("tennistv") || combined.includes("tennis channel")) return "Tennis Channel";
  if (combined.includes("ppv")) return "PPV";
  return "";
}

function classifySport(title: string, groupTitle: string): SportKey {
  const tl = title.toLowerCase();
  const gl = groupTitle.toLowerCase();
  const all = `${tl} ${gl}`;

  if (/\b(boxing|boxeo)\b/i.test(all)) return "boxing";
  // Check Soccer FIRST so DAZN/Paramount/Stan/PPV soccer matches never land in Boxing or Other.
  if (
    all.includes("premier league") ||
    all.includes("la liga") ||
    all.includes("laliga") ||
    all.includes("bundesliga") ||
    all.includes("serie a") ||
    all.includes("ligue 1") ||
    all.includes("champions league") ||
    all.includes("europa league") ||
    all.includes("fifa") ||
    all.includes("world cup") ||
    all.includes("concacaf") ||
    all.includes("copa ") ||
    all.includes("liga mx") ||
    all.includes("fa cup") ||
    all.includes("efl ") ||
    all.includes("soccer") ||
    all.includes("football (soccer)") ||
    all.includes("premiership") ||
    all.includes("eredivisie") ||
    all.includes("scottish") ||
    all.includes("nwsl") ||
    all.includes("wsl") ||
    all.includes("jupiler") ||
    all.includes("championship") ||
    all.includes("united") ||
    all.includes("hotspur") ||
    all.includes("albion") ||
    all.includes("athletic") ||
    all.includes("arsenal") ||
    all.includes("everton") ||
    all.includes("juventus") ||
    all.includes("sassuolo") ||
    all.includes("napoli") ||
    all.includes("bologna") ||
    all.includes("ajax") ||
    all.includes("barcelona") ||
    all.includes("real sociedad") ||
    all.includes("racing santander") ||
    all.includes("sporting gijón") ||
    all.includes("sporting gijon") ||
    all.includes("mls") ||
    /\bepl\b/.test(all) ||
    /\bucl\b/.test(all) ||
    /\busl\b/.test(all) ||
    /^vix\s*\|/i.test(title)
  ) {
    return "soccer";
  }

  if (all.includes("wnba")) return "wnba";
  if (/\bnba\b/.test(all)) return "nba";
  if (/\bnfl\b/.test(all) || all.includes("sunday ticket")) return "nfl";
  if (/\bnhl\b/.test(all) || all.includes("flohockey") || /\b(ahl|ohl|whl|qmjhl|echl)\b/.test(all) || all.includes("hockey")) {
    return "nhl";
  }
  if (/\bmlb\b/.test(all) || all.includes("baseball")) return "mlb";
  if (
    all.includes("ncaa") ||
    /\b(ncaaf|ncaam|cfb|cbb|accnx|secn\+|b1g\+)\b/.test(all) ||
    all.includes("college ")
  ) {
    return "ncaa";
  }
  if (
    /\b(ufc|mma|bellator|pfl|cffc|lfa|invicta|ksw|rizin|pancrase|bkfc)\b/.test(all) ||
    all.includes("one championship") ||
    all.includes("cage fury")
  ) {
    return "ufc";
  }
  if (
    all.includes("boxing") ||
    all.includes("matchroom") ||
    all.includes("top rank") ||
    all.includes("golden boy") ||
    all.includes("queensberry") ||
    all.includes("bare knuckle") ||
    all.includes("triller") ||
    all.includes("wwe") ||
    all.includes("aew") ||
    all.includes("wrestling") ||
    /\bpbc\b/.test(all) ||
    /\bppv\b/.test(all)
  ) {
    return "boxing";
  }
  if (
    /\bf1\b/.test(all) ||
    all.includes("formula 1") ||
    all.includes("formula 2") ||
    all.includes("motogp") ||
    all.includes("nascar") ||
    all.includes("indycar") ||
    all.includes("imsa") ||
    all.includes("supercross") ||
    all.includes("grand prix") ||
    all.includes("motorsport") ||
    /\b(wec|wrc)\b/.test(all)
  ) {
    return "motorsports";
  }
  if (
    all.includes("tennis") ||
    /\b(atp|wta)\b/.test(all) ||
    all.includes("challenger") ||
    all.includes("wimbledon") ||
    all.includes("davis cup")
  ) {
    return "tennis";
  }
  if (
    /\bpga\b/.test(all) ||
    /\blpga\b/.test(all) ||
    all.includes("liv golf") ||
    all.includes("masters") ||
    all.includes("ryder cup") ||
    all.includes("golf")
  ) {
    return "golf";
  }
  if (all.includes("peacock") || all.includes("amazon") || all.includes("prime video")) {
    return "streaming";
  }
  return "other";
}

function cleanEventTitle(raw: string): string {
  let t = raw.trim();
  // Strip leading region or provider pipe prefixes like "US | ", "UK | ", "STAN | ", "Paramount | ", "DAZN | "
  t = t.replace(
    /^(?:us|uk|ca|eu|au|int|dazn|stan|paramount|espn\+?|peacock|amazon|prime(?:\s*video)?|ppv|vix|nba|nfl|nhl|mlb|wnba|mls|ufc|mma|ncaa|f1|pga)\s*\|\s*/i,
    "",
  );
  // Strip trailing timestamps such as "(2026-11-22 09:00:00)" or "Nov 24 7:00 PM ET"
  t = t.replace(/\s*\(\d{4}-\d{2}-\d{2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?)?\)\s*$/g, "");
  t = t.replace(
    /\s*\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{1,2}:\d{2}\s*(?:AM|PM)\s*(?:ET|EST|EDT)\b\s*/gi,
    " ",
  );
  // Normalize separators without turning underscores into "vs."
  t = t.replace(/\s*\|\s*/g, ": ");
  t = t.replace(/\s+_\s+/g, " - ");
  t = t.replace(/_/g, " ");
  t = t.replace(/\s+vs?\s+/gi, " vs. ");
  t = t.replace(/\s+/g, " ").trim();
  return t || raw.trim();
}

function isPlaceholderOrNonLive(rawTitle: string, isLinear = false): boolean {
  const t = rawTitle.trim();
  if (!t) return true;
  if (/^\d{1,5}$/.test(t)) return true;
  if (/^[^:|\-\u2013\u2014]{1,32}\d{1,4}\s*[:|\-\u2013\u2014]\s*$/.test(t)) return true;
  if (!isLinear && PLACEHOLDER_NUMBER_RE.test(t)) return true;
  if (PLACEHOLDER_GENERIC_RE.test(t)) return true;
  if (PLACEHOLDER_SUFFIX_RE.test(t)) return true;
  if (MINOR_SINGLE_SLOT_RE.test(t)) {
    const low = t.toLowerCase();
    if (!low.includes(" vs") && !low.includes(" @ ") && !low.includes(" - ")) {
      return true;
    }
  }
  if (/\((?:only\s+on\s+match\s*day|on\s+match\s*day)\)/i.test(t)) {
    const low = t.toLowerCase();
    if (!low.includes(" vs") && !low.includes(" @ ")) {
      return true;
    }
  }
  if (/^\[(?:ppv|live)?\s*event\s*\d+\]$/i.test(t)) return true;
  const lower = t.toLowerCase();
  return NON_LIVE_CUES.some((cue) => lower.includes(cue));
}

const ASCII_FOLD: Record<string, string> = {
  á: "a", à: "a", â: "a", ä: "a", ã: "a", å: "a",
  é: "e", è: "e", ê: "e", ë: "e",
  í: "i", ì: "i", î: "i", ï: "i", ı: "i",
  ó: "o", ò: "o", ô: "o", ö: "o", õ: "o", ø: "o",
  ú: "u", ù: "u", û: "u", ü: "u",
  ñ: "n", ç: "c", ý: "y", ÿ: "y",
  ž: "z", š: "s", ş: "s", ğ: "g", ć: "c", ł: "l",
};

function normalizeForMatch(input: string): string {
  let folded = "";
  const lower = input.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    folded += ASCII_FOLD[ch] || ch;
  }
  const cleaned = folded.replace(/[^a-z0-9]+/g, " ").trim();
  return cleaned ? ` ${cleaned} ` : " ";
}

function loadEspnTeamLogos(nowMs: number, bypassCache: boolean): TeamLogoEntry[] {
  if (!bypassCache && memTeams && nowMs - memTeams.storedAt < TEAMS_TTL_MS) {
    return memTeams.value;
  }
  if (!bypassCache) {
    const cached = readKvJson<TeamLogoEntry[]>("espn_teams_v1", TEAMS_TTL_MS, nowMs);
    if (cached && cached.length > 0) {
      memTeams = { storedAt: nowMs, value: cached };
      return cached;
    }
  }

  const entries: TeamLogoEntry[] = [];
  const seenTeam = new Set<string>();
  try {
    const bodies = fetchManyTexts(ESPN_TEAM_LEAGUES.map((l) => l.url), 4000);
    for (let i = 0; i < ESPN_TEAM_LEAGUES.length; i++) {
      const body = bodies[i];
      if (!body) continue;
      const sport = ESPN_TEAM_LEAGUES[i].sport;
      try {
        const data = JSON.parse(body);
        const teams = data?.sports?.[0]?.leagues?.[0]?.teams;
        if (!Array.isArray(teams)) continue;
        for (const item of teams) {
          const t = item?.team;
          if (!t) continue;
          const logo = String(t?.logos?.[0]?.href || t?.logo || "").trim();
          if (!logo || !/^https?:\/\//i.test(logo)) continue;

          const dedupeKey = `${sport}|${String(t.displayName || "").toLowerCase()}`;
          if (seenTeam.has(dedupeKey)) continue;
          seenTeam.add(dedupeKey);

          const keys: string[] = [];
          const seenKey = new Set<string>();
          for (const raw of [t.displayName, t.shortDisplayName, t.name]) {
            if (typeof raw !== "string") continue;
            const norm = normalizeForMatch(raw).trim();
            if (norm.length >= 4 && !GENERIC_TEAM_KEYS.has(norm) && !seenKey.has(norm)) {
              seenKey.add(norm);
              keys.push(norm);
            }
          }
          if (keys.length > 0) {
            entries.push({ s: sport, l: logo, k: keys });
          }
        }
      } catch {
        // Ignore individual malformed team directory responses.
      }
    }
  } catch {
    // Team directory lookup is best-effort only.
  }

  if (entries.length > 0) {
    memTeams = { storedAt: nowMs, value: entries };
    writeKvJson("espn_teams_v1", entries, nowMs);
  }
  return entries;
}

function findBestTeamLogoInText(paddedHay: string, sport: SportKey, teams: TeamLogoEntry[]): string {
  let bestLogo = "";
  let bestLen = 0;
  for (const entry of teams) {
    if (entry.s !== sport && sport !== "other" && sport !== "streaming") continue;
    for (const key of entry.k) {
      if (key.length > bestLen && paddedHay.includes(` ${key} `)) {
        bestLen = key.length;
        bestLogo = entry.l;
      }
    }
  }
  return bestLogo;
}

function matchTeamLogo(title: string, sport: SportKey, teams: TeamLogoEntry[]): string {
  if (teams.length === 0) return "";
  const colonIdx = title.lastIndexOf(":");
  if (colonIdx >= 0 && title.length - colonIdx > 5) {
    const hit = findBestTeamLogoInText(normalizeForMatch(title.slice(colonIdx + 1)), sport, teams);
    if (hit) return hit;
  }
  return findBestTeamLogoInText(normalizeForMatch(title), sport, teams);
}

function findFlagInText(paddedHay: string): string {
  let bestCode = "";
  let bestPos = Number.MAX_SAFE_INTEGER;
  let bestLen = 0;
  for (const [name, code] of COUNTRY_FLAGS) {
    const pos = paddedHay.indexOf(` ${name} `);
    if (pos >= 0 && (pos < bestPos || (pos === bestPos && name.length > bestLen))) {
      bestPos = pos;
      bestLen = name.length;
      bestCode = code;
    }
  }
  return bestCode ? `https://flagcdn.com/w160/${bestCode}.png` : "";
}

function matchCountryFlag(cleanTitle: string, rawTitle: string): string {
  const colonIdx = cleanTitle.lastIndexOf(":");
  if (colonIdx >= 0 && cleanTitle.length - colonIdx > 5) {
    const hit = findFlagInText(normalizeForMatch(cleanTitle.slice(colonIdx + 1)));
    if (hit) return hit;
  }
  const fullHit = findFlagInText(normalizeForMatch(cleanTitle));
  if (fullHit) return fullHit;
  return findFlagInText(normalizeForMatch(rawTitle));
}

function matchCompetitionLogo(rawTitle: string, cleanTitle: string, groupTitle: string, platform: string): string {
  const hay = `${rawTitle} ${cleanTitle} ${groupTitle}`.toLowerCase();
  if (/\bwsl\b/.test(hay) || hay.includes("frauen bundesliga") || hay.includes("serie a women")) {
    if (/\bwsl\b/.test(hay)) return "https://a.espncdn.com/i/leaguelogos/soccer/500/2323.png";
  }
  if (hay.includes("premier league") || /\bepl\b/.test(hay)) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/23.png";
  }
  if (hay.includes("efl championship") || /\bchampionship\b/.test(hay)) {
    if (hay.includes("soccer") || hay.includes("hull") || hay.includes("efl")) {
      return "https://a.espncdn.com/i/leaguelogos/soccer/500/24.png";
    }
  }
  if (hay.includes("la liga") || hay.includes("laliga")) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/15.png";
  }
  if (hay.includes("bundesliga")) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/10.png";
  }
  if (hay.includes("serie a")) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/12.png";
  }
  if (hay.includes("ligue 1")) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/9.png";
  }
  if (hay.includes("champions league") || /\bucl\b/.test(hay)) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/2.png";
  }
  if (hay.includes("europa league")) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/2310.png";
  }
  if (hay.includes("fifa") || hay.includes("world cup")) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/4.png";
  }
  if (hay.includes("eredivisie")) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/11.png";
  }
  if (/\bmls\b/.test(hay)) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/19.png";
  }
  if (hay.includes("liga mx")) {
    return "https://a.espncdn.com/i/leaguelogos/soccer/500/22.png";
  }
  if (hay.includes("secn+") || hay.includes("sec network")) {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/sec-network-us.png";
  }
  if (hay.includes("accnx") || hay.includes("acc network")) {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/acc-network-us.png";
  }
  if (hay.includes("b1g+") || hay.includes("big ten")) {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/big-ten-network-us.png";
  }
  if (/\bcbc\b/.test(hay)) {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/canada/cbc-ca.png";
  }
  if (hay.includes("sportsnet")) {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/canada/sportsnet-ca.png";
  }
  if (/\btsn\b/.test(hay)) {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/canada/tsn-1-ca.png";
  }
  if (
    hay.includes("ski") ||
    hay.includes("slalom") ||
    hay.includes("snooker") ||
    hay.includes("curling") ||
    hay.includes("eurosport") ||
    hay.includes("lillehammer") ||
    hay.includes("gurgl") ||
    hay.includes("gsoc")
  ) {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-kingdom/eurosport-1-uk.png";
  }
  if (hay.includes("darts") || /\bpdc\b/.test(hay)) {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-kingdom/sky-sports-arena-uk.png";
  }
  if (platform === "Stan Sport") {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/australia/stan-sport-au.png";
  }
  if (platform === "Paramount+") {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/paramount-plus-us.png";
  }
  if (platform === "Peacock") {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/nbc-peacock-flat-us.png";
  }
  if (platform === "DAZN") {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-kingdom/dazn-ppv-uk.png";
  }
  if (platform === "ESPN+") {
    return "https://raw.githubusercontent.com/tv-logo/tv-logos/main/countries/united-states/espn-plus-us.png";
  }
  return "";
}

function isUsableM3uLogo(rawLogo: string): boolean {
  const trimmed = rawLogo.trim();
  return Boolean(
    trimmed &&
      /^https?:\/\//i.test(trimmed) &&
      !trimmed.startsWith("/media/") &&
      !trimmed.includes("live-events-vod.png"),
  );
}

function resolveLogo(
  feed: ParsedFeed,
  title: string,
  effectiveSport: SportKey,
  espn: EspnGame | null,
  teams: TeamLogoEntry[],
): string {
  if (espn && espn.logo && espn.logo !== SPORT_LOGOS[espn.sport]) {
    return espn.logo;
  }
  const teamLogo = matchTeamLogo(title, effectiveSport, teams);
  if (teamLogo) return teamLogo;

  const flagLogo = matchCountryFlag(title, feed.rawTitle);
  if (flagLogo) return flagLogo;

  const compLogo = matchCompetitionLogo(feed.rawTitle, feed.cleanTitle, feed.groupTitle, feed.platform);
  if (compLogo) return compLogo;

  if (isUsableM3uLogo(feed.logo)) return feed.logo.trim();
  return SPORT_LOGOS[effectiveSport] || SPORT_LOGOS.other;
}

const ATTR_RE_MAP: Record<string, RegExp> = {
  "group-title": /group-title="([^"]*)"/i,
  "tvg-id": /tvg-id="([^"]*)"/i,
  "tvg-logo": /tvg-logo="([^"]*)"/i,
};

function extractAttr(line: string, name: string): string {
  const re = ATTR_RE_MAP[name] || (ATTR_RE_MAP[name] = new RegExp(`${name}="([^"]*)"`, "i"));
  const m = line.match(re);
  return m ? m[1].trim() : "";
}

function findExtInfTitleComma(line: string): number {
  let start = line.indexOf(":");
  if (start < 0) start = 0;
  let inQuotes = false;
  for (let i = start + 1; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i - 1] !== "\\") {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      return i;
    }
  }
  return line.lastIndexOf(",");
}

function parseM3uFeeds(
  m3uUrl: string,
  nowMs: number,
  selectedGroups: string[],
  hideAdultGroups = true,
  timeoutMs?: number,
  marketScope: MarketScope = "all",
  autoSelectLiveGroups = false,
): { feeds: ParsedFeed[]; rawCount: number; sourceGroups: string[] } {
  const text = fetchText(m3uUrl, timeoutMs);
  const feeds: ParsedFeed[] = [];
  const discoveredByLower = new Map<string, string>();
  const groupMatches = compileGroupMatcher(selectedGroups);
  const groupIncludedCache = new Map<string, boolean>();
  const hasSelected = selectedGroups.length > 0;
  let rawCount = 0;
  let pos = 0;
  const len = text.length;

  while (pos < len) {
    const extIdx = text.indexOf("#EXTINF:", pos);
    if (extIdx < 0) break;
    let eol = text.indexOf("\n", extIdx);
    if (eol < 0) eol = len;
    const line = text.slice(extIdx, eol).trim();

    let nextEol = text.indexOf("\n", eol + 1);
    if (nextEol < 0) nextEol = len;
    let streamUrl = text.slice(eol + 1, nextEol).trim();

    // Skip extra comment lines like #EXTVLCOPT between #EXTINF and stream URL
    let scanPos = nextEol + 1;
    while (streamUrl.startsWith("#") && scanPos < len) {
      let nextLineEnd = text.indexOf("\n", scanPos);
      if (nextLineEnd < 0) nextLineEnd = len;
      streamUrl = text.slice(scanPos, nextLineEnd).trim();
      scanPos = nextLineEnd + 1;
    }

    const commaIdx = findExtInfTitleComma(line);
    if (commaIdx >= 0 && streamUrl && !streamUrl.startsWith("#")) {
      const rawTitle = line.slice(commaIdx + 1).trim();
      const groupTitle = extractAttr(line, "group-title") || "Uncategorized";
      let included = false;
      if (groupTitle) {
        const gl = groupTitle.toLowerCase();
        if (!discoveredByLower.has(gl)) discoveredByLower.set(gl, groupTitle);
        if (hasSelected || autoSelectLiveGroups) {
          let cachedInc = groupIncludedCache.get(gl);
          if (cachedInc === undefined) {
            cachedInc =
              !(hideAdultGroups && isAdultGroup(groupTitle)) &&
              isGroupInMarketScope(groupTitle, marketScope) &&
              (hasSelected ? groupMatches(groupTitle) : isLikelyLiveEventGroup(groupTitle));
            groupIncludedCache.set(gl, cachedInc);
          }
          included = cachedInc;
        }
      }
      if (included) {
        rawCount++;
        if (!isPlaceholderOrNonLive(rawTitle, false)) {
          const cleanTitle = cleanEventTitle(rawTitle);
          if (!isPlaceholderOrNonLive(cleanTitle, false)) {
            const parsedStartMs = parseTitleTimestampMs(rawTitle, nowMs, groupTitle);
            const sport = classifySport(rawTitle, groupTitle);
            feeds.push({
              rawTitle,
              cleanTitle,
              groupTitle,
              tvgId: extractAttr(line, "tvg-id"),
              streamId: "",
              logo: extractAttr(line, "tvg-logo"),
              url: streamUrl.trim(),
              sport,
              platform: detectPlatform(rawTitle, groupTitle),
              parsedStartMs,
            });
          }
        }
      }
    }
    pos = scanPos;
  }

  return { feeds, rawCount, sourceGroups: Array.from(discoveredByLower.values()) };
}

type XtreamCategory = {
  category_id?: string | number;
  category_name?: string;
};

type XtreamStream = {
  name?: string;
  stream_id?: string | number;
  stream_icon?: string;
  epg_channel_id?: string;
  category_id?: string | number;
};

type XtreamAccountInfo = {
  ok: boolean;
  status: string;
  activeCons: string;
  maxCons: string;
  message: string;
};

function buildXtreamApiUrl(
  baseUrl: string,
  username: string,
  password: string,
  action?: string,
  extraParams?: Record<string, string>
): string {
  const parts = [
    `username=${encodeURIComponent(username)}`,
    `password=${encodeURIComponent(password)}`,
  ];
  if (action) {
    parts.push(`action=${encodeURIComponent(action)}`);
  }
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) {
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    }
  }
  return `${baseUrl}/player_api.php?${parts.join("&")}`;
}

function checkXtreamAccount(baseUrl: string, username: string, password: string): XtreamAccountInfo {
  const raw = fetchText(buildXtreamApiUrl(baseUrl, username, password));
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      status: "invalid",
      activeCons: "",
      maxCons: "",
      message: "Xtream server returned invalid JSON during authentication.",
    };
  }
  const userInfo = data?.user_info;
  if (!userInfo || typeof userInfo !== "object") {
    return {
      ok: false,
      status: "invalid",
      activeCons: "",
      maxCons: "",
      message: "Xtream server response did not include user_info.",
    };
  }
  const authVal = userInfo.auth;
  const authed = authVal === 1 || authVal === "1" || authVal === true;
  const status = String(userInfo.status || (authed ? "Active" : "Denied"));
  const activeCons = userInfo.active_cons != null ? String(userInfo.active_cons) : "";
  const maxCons = userInfo.max_connections != null ? String(userInfo.max_connections) : "";
  if (!authed) {
    return {
      ok: false,
      status,
      activeCons,
      maxCons,
      message: `Xtream login rejected (status: ${status}).`,
    };
  }
  if (status.toLowerCase() !== "active") {
    return {
      ok: false,
      status,
      activeCons,
      maxCons,
      message: `Xtream account is not active (status: ${status}).`,
    };
  }
  return {
    ok: true,
    status,
    activeCons,
    maxCons,
    message: `Xtream account ${status}${maxCons ? ` (${activeCons || "0"}/${maxCons} connections)` : ""}.`,
  };
}

function parseXtreamJsonArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function fetchXtreamCategoriesOnly(
  baseUrl: string,
  username: string,
  password: string,
  timeoutMs?: number,
): string[] {
  const catsRaw = fetchText(buildXtreamApiUrl(baseUrl, username, password, "get_live_categories"), timeoutMs);
  const categories = parseXtreamJsonArray<XtreamCategory>(catsRaw);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const cat of categories) {
    const name = String(cat?.category_name || "").trim();
    if (!name) continue;
    const low = name.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      out.push(name);
    }
  }
  return out;
}

function fetchXtreamCategoryBatches(
  baseUrl: string,
  username: string,
  password: string,
  categoryIds: string[],
): { streams: XtreamStream[]; anySucceeded: boolean; failedBatches: number } {
  const streams: XtreamStream[] = [];
  let anySucceeded = false;
  let failedBatches = 0;
  const chunkSize = 8;
  for (let i = 0; i < categoryIds.length; i += chunkSize) {
    const chunk = categoryIds.slice(i, i + chunkSize);
    const urls = chunk.map((id) =>
      buildXtreamApiUrl(baseUrl, username, password, "get_live_streams", { category_id: id })
    );
    const bodies = fetchManyTexts(urls, 4000);
    let batchFailed = false;
    for (const body of bodies) {
      if (body !== null) {
        anySucceeded = true;
        const items = parseXtreamJsonArray<XtreamStream>(body);
        for (let j = 0; j < items.length; j++) streams.push(items[j]);
      } else {
        batchFailed = true;
      }
    }
    if (batchFailed) failedBatches++;
  }
  return { streams, anySucceeded, failedBatches };
}

function parseXtreamFeeds(
  baseUrl: string,
  username: string,
  password: string,
  output: "ts" | "m3u8",
  nowMs: number,
  selectedGroups: string[],
  mark: (stage: string) => void,
  hideAdultGroups = true,
  marketScope: MarketScope = "all",
  autoSelectLiveGroups = false,
): { feeds: ParsedFeed[]; rawCount: number; sourceGroups: string[] } {
  mark("Xtream categories");
  const catNameById = new Map<string, string>();
  const discoveredByLower = new Map<string, string>();
  const selectedIds: string[] = [];
  const groupMatches = compileGroupMatcher(selectedGroups);
  const hasSelected = selectedGroups.length > 0;
  let categoriesLoaded = false;

  try {
    const catsRaw = fetchText(buildXtreamApiUrl(baseUrl, username, password, "get_live_categories"));
    const categories = parseXtreamJsonArray<XtreamCategory>(catsRaw);
    categoriesLoaded = categories.length > 0;
    for (const cat of categories) {
      const id = String(cat?.category_id ?? "").trim();
      const name = String(cat?.category_name || "").trim();
      if (!id) continue;
      catNameById.set(id, name);
      if (name) {
        const nl = name.toLowerCase();
        if (!discoveredByLower.has(nl)) discoveredByLower.set(nl, name);
      }
      if (
        (hasSelected || autoSelectLiveGroups) &&
        !(hideAdultGroups && isAdultGroup(name)) &&
        isGroupInMarketScope(name, marketScope) &&
        (hasSelected ? groupMatches(name) : isLikelyLiveEventGroup(name))
      ) {
        selectedIds.push(id);
      }
    }
  } catch {
    // Fall back to fetching get_live_streams directly if categories fail.
  }

  if (!hasSelected && !autoSelectLiveGroups) {
    return { feeds: [], rawCount: 0, sourceGroups: Array.from(discoveredByLower.values()) };
  }

  const targetIds = selectedIds;
  const includedCatIds = new Set<string>(selectedIds);
  const groupIncludedCache = new Map<string, boolean>();

  let streams: XtreamStream[] = [];
  if (categoriesLoaded && selectedIds.length === 0) {
    return { feeds: [], rawCount: 0, sourceGroups: Array.from(discoveredByLower.values()) };
  }

  if (categoriesLoaded && targetIds.length > 0) {
    mark("Xtream streams: " + targetIds.length + " categories");
    const batch = fetchXtreamCategoryBatches(baseUrl, username, password, targetIds);
    if (batch.anySucceeded) {
      streams = batch.streams;
    } else {
      mark("Xtream full stream list");
      const fullRaw = fetchText(buildXtreamApiUrl(baseUrl, username, password, "get_live_streams"));
      streams = parseXtreamJsonArray<XtreamStream>(fullRaw);
    }
  } else {
    mark("Xtream full stream list");
    const fullRaw = fetchText(buildXtreamApiUrl(baseUrl, username, password, "get_live_streams"));
    streams = parseXtreamJsonArray<XtreamStream>(fullRaw);
  }

  mark("Xtream parsing: " + streams.length + " streams");
  const ext = output === "ts" ? "ts" : "m3u8";
  const encUser = encodeURIComponent(username);
  const encPass = encodeURIComponent(password);
  const seenStreamIds = new Set<string>();
  const feeds: ParsedFeed[] = [];
  let rawCount = 0;

  for (const item of streams) {
    const rawTitle = String(item?.name || "").trim();
    const streamId = String(item?.stream_id ?? "").trim();
    if (!rawTitle || !streamId || seenStreamIds.has(streamId)) continue;
    seenStreamIds.add(streamId);

    const catId = String(item?.category_id ?? "").trim();
    const groupTitle = catNameById.get(catId) || "";
    if (categoriesLoaded) {
      if (!includedCatIds.has(catId)) continue;
    } else {
      let cachedInc = groupIncludedCache.get(groupTitle);
      if (cachedInc === undefined) {
        cachedInc =
          !(hideAdultGroups && isAdultGroup(groupTitle)) &&
          isGroupInMarketScope(groupTitle, marketScope) &&
          (hasSelected ? groupMatches(groupTitle) : isLikelyLiveEventGroup(groupTitle));
        groupIncludedCache.set(groupTitle, cachedInc);
      }
      if (!cachedInc) continue;
    }

    rawCount++;
    if (isPlaceholderOrNonLive(rawTitle, false)) continue;
    const cleanTitle = cleanEventTitle(rawTitle);
    if (isPlaceholderOrNonLive(cleanTitle, false)) continue;

    const parsedStartMs = parseTitleTimestampMs(rawTitle, nowMs, groupTitle);
    const sport = classifySport(rawTitle, groupTitle);
    const streamUrl = `${baseUrl}/live/${encUser}/${encPass}/${encodeURIComponent(streamId)}.${ext}`;
    feeds.push({
      rawTitle,
      cleanTitle,
      groupTitle,
      tvgId: String(item?.epg_channel_id || "").trim(),
      streamId,
      logo: String(item?.stream_icon || "").trim(),
      url: streamUrl,
      sport,
      platform: detectPlatform(rawTitle, groupTitle),
      parsedStartMs,
    });
  }

  return { feeds, rawCount, sourceGroups: Array.from(discoveredByLower.values()) };
}

function buildTeamInfo(comp: any): EspnTeamInfo | null {
  const t = comp?.team;
  if (!t) return null;
  const displayName = String(t.displayName || "").trim();
  const shortDisplayName = String(t.shortDisplayName || "").trim();
  const name = String(t.name || "").trim();
  const location = String(t.location || "").trim();
  const abbreviation = String(t.abbreviation || "").trim();
  const logo = String(t.logo || "").trim();

  const keys = buildTeamKeys(displayName, shortDisplayName, name, location);
  return { displayName, shortDisplayName, name, location, abbreviation, logo, keys };
}

function extractEventTokens(ev: any, cfg: (typeof ESPN_LEAGUES)[number]): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (tok: string) => {
    const clean = tok.trim().toLowerCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    tokens.push(clean);
  };

  const evName = String(ev?.name || "").trim();
  const shortName = String(ev?.shortName || "").trim();

  if (cfg.id === "ufc") {
    const numMatch = `${evName} ${shortName}`.toLowerCase().match(/ufc\s+\d+/);
    if (numMatch) add(numMatch[0]);
    const comps = Array.isArray(ev?.competitions) ? ev.competitions : [];
    const mainComp = comps.length > 0 ? comps[comps.length - 1] : null;
    const fighters = Array.isArray(mainComp?.competitors) ? mainComp.competitors : [];
    for (const f of fighters) {
      const full = String(f?.athlete?.displayName || f?.athlete?.shortName || "").trim();
      if (full) {
        const parts = full.split(/\s+/);
        const last = parts[parts.length - 1];
        if (last && last.length >= 4) add(last);
      }
    }
    return tokens;
  }

  if (shortName.length >= 5 && !GENERIC_EVENT_WORDS.has(shortName.toLowerCase())) {
    add(shortName);
  }
  const words = `${evName} ${shortName}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/);
  for (const w of words) {
    if (w.length >= 5 && !GENERIC_EVENT_WORDS.has(w)) {
      add(w);
    }
  }
  if (cfg.id === "f1") {
    const gpMatch = evName.toLowerCase().match(/([a-z][a-z\s-]{2,24}\s+grand\s+prix)/);
    if (gpMatch) {
      const phrase = gpMatch[1].replace(/\bformula\s*1\b/gi, "").replace(/\brole[xz]\b|\bheineken\b|\baramco\b|\bqatar\s+airways\b|\bcrypto\.com\b|\bpirelli\b/gi, "").trim();
      if (phrase.length >= 12) add(phrase);
    }
  }
  return tokens;
}

function loadEspnGames(
  nowMs: number,
  bypassCache: boolean,
  tokenOnly = false,
): EspnGame[] {
  const leagues = tokenOnly ? ESPN_SUPPLEMENT_LEAGUES : ESPN_LEAGUES;
  const cacheKey = tokenOnly ? "espn_supplement_v1" : "espn_v4";
  const mem = tokenOnly ? memEspnTokens : memEspn;
  if (!bypassCache && mem && nowMs - mem.storedAt < ESPN_TTL_MS) {
    return mem.value;
  }
  if (!bypassCache) {
    const cached = readKvJson<EspnGame[]>(cacheKey, ESPN_TTL_MS, nowMs);
    if (cached) {
      if (tokenOnly) memEspnTokens = { storedAt: nowMs, value: cached };
      else memEspn = { storedAt: nowMs, value: cached };
      return cached;
    }
  }

  const bodies = fetchManyTexts(leagues.map((l) => l.url), 4000);
  const games: EspnGame[] = [];
  const seenGameIds = new Set<string>();
  let succeeded = 0;

  for (let i = 0; i < leagues.length; i++) {
    const body = bodies[i];
    if (!body) continue;
    succeeded++;
    const cfg = leagues[i];
    try {
      const data = JSON.parse(body);
      const events = Array.isArray(data?.events) ? data.events : [];
      for (const ev of events) {
        const gameId = String(ev?.id || `${cfg.id}_${games.length}`);
        if (seenGameIds.has(gameId)) continue;
        seenGameIds.add(gameId);
        const state = String(ev?.status?.type?.state || "").toLowerCase();
        const startMs = parseIsoMs(String(ev?.date || ""));
        if (!Number.isFinite(startMs)) continue;
        if (state === "post" && (startMs < nowMs - 8 * 3600 * 1000 || startMs > nowMs)) continue;

        const isLive = state === "in" || state === "delayed";
        const normalizedState: "pre" | "in" | "delayed" | "post" =
          state === "in" ? "in" : state === "delayed" ? "delayed" : state === "post" ? "post" : "pre";
        const shortDetail = String(ev?.status?.type?.shortDetail || "").trim();
        if (!isLive && state !== "post") {
          const minMs = cfg.multiDay ? nowMs - 48 * 3600 * 1000 : nowMs - 4 * 3600 * 1000;
          const maxMs = nowMs + 72 * 3600 * 1000;
          if (startMs < minMs || startMs > maxMs) continue;
        }

        const comps = Array.isArray(ev?.competitions) ? ev.competitions : [];
        const comp0 = comps[0] || {};
        const venue = String(comp0?.venue?.fullName || "").trim();

        const broadcasts: string[] = [];
        const bSeen = new Set<string>();
        for (const b of Array.isArray(comp0?.broadcasts) ? comp0.broadcasts : []) {
          if (Array.isArray(b?.names)) {
            for (const n of b.names) {
              if (typeof n === "string" && n.trim() && !bSeen.has(n.toLowerCase())) {
                bSeen.add(n.toLowerCase());
                broadcasts.push(n.trim());
              }
            }
          }
        }
        for (const g of Array.isArray(comp0?.geoBroadcasts) ? comp0.geoBroadcasts : []) {
          const n = String(g?.media?.shortName || g?.media?.name || "").trim();
          if (n && !bSeen.has(n.toLowerCase())) {
            bSeen.add(n.toLowerCase());
            broadcasts.push(n);
          }
        }

        if (cfg.matchMode === "tokens") {
          const tokens = extractEventTokens(ev, cfg);
          if (tokens.length === 0) continue;
          const evName = String(ev?.name || ev?.shortName || `${cfg.label} Event`).trim();
          games.push({
            id: gameId,
            leagueId: cfg.id,
            leagueLabel: cfg.label,
            sport: cfg.sport,
            name: evName,
            startMs,
            venue,
            broadcasts,
            home: null,
            away: null,
            tokens,
            logo: SPORT_LOGOS[cfg.sport],
            isLive,
            statusDetail: shortDetail,
            state: normalizedState,
            shortDetail,
          });
          continue;
        }

        const competitors = Array.isArray(comp0?.competitors) ? comp0.competitors : [];
        const homeRaw = competitors.find((c: any) => c?.homeAway === "home") || competitors[0];
        const awayRaw = competitors.find((c: any) => c?.homeAway === "away") || competitors[1];
        const home = buildTeamInfo(homeRaw);
        const away = buildTeamInfo(awayRaw);
        if (!home || !away || home.keys.length === 0 || away.keys.length === 0) continue;

        const awayScore = String(awayRaw?.score ?? "").trim();
        const homeScore = String(homeRaw?.score ?? "").trim();
        const scorePart = isLive && awayScore !== "" && homeScore !== ""
          ? `${away.shortDisplayName} ${awayScore} – ${homeScore} ${home.shortDisplayName}`
          : "";
        const statusDetail = [shortDetail, scorePart].filter(Boolean).join(" · ");

        games.push({
          id: gameId,
          leagueId: cfg.id,
          leagueLabel: cfg.label,
          sport: cfg.sport,
          name: `${away.displayName || "Away"} vs. ${home.displayName || "Home"}`,
          startMs,
          venue,
          broadcasts,
          home,
          away,
          tokens: [],
          logo: home.logo || away.logo || SPORT_LOGOS[cfg.sport],
          isLive,
          statusDetail,
          state: normalizedState,
          shortDetail,
          awayScore: awayScore || undefined,
          homeScore: homeScore || undefined,
          awayWinner: Boolean(awayRaw?.winner),
          homeWinner: Boolean(homeRaw?.winner),
        });
      }
    } catch {
      // Ignore malformed individual scoreboard responses.
    }
  }

  if (succeeded === 0) {
    return readKvJsonStale<EspnGame[]>(cacheKey, 7_200_000, nowMs) || (mem ? mem.value : []);
  }
  applyGameLifecycleTracking(games, nowMs);
  if (tokenOnly) memEspnTokens = { storedAt: nowMs, value: games };
  else memEspn = { storedAt: nowMs, value: games };
  writeKvJson(cacheKey, games, nowMs);
  return games;
}

function loadSchedules(
  nowMs: number,
  tickarrEnabled: boolean,
  bypassCache: boolean,
): { espnBase: EspnGame[]; tickarrGames: EspnGame[] } {
  let tickarrGames: EspnGame[] = [];
  if (tickarrEnabled) {
    try {
      tickarrGames = loadTickarrGames(nowMs, new Set(), bypassCache);
    } catch {
      tickarrGames = [];
    }
    if (tickarrGames.length > 0) {
      const tickarrIds = new Set(tickarrGames.map((g) => g.id));
      let tokenGames: EspnGame[] = [];
      try {
        tokenGames = loadEspnGames(nowMs, bypassCache, true).filter((g) => !tickarrIds.has(g.id));
      } catch {
        tokenGames = [];
      }
      return { espnBase: tokenGames, tickarrGames };
    }
  }
  let espnBase: EspnGame[] = [];
  try {
    espnBase = loadEspnGames(nowMs, bypassCache, false);
  } catch {
    espnBase = [];
  }
  return { espnBase, tickarrGames };
}

function isTeamChannelGroup(groupTitle: string): boolean {
  return /\bteams\b/i.test(groupTitle);
}

type PreparedGame = {
  game: EspnGame;
  homeNeedles: string[];
  awayNeedles: string[];
  tokenNeedles: string[];
};

type PreparedEspnIndex = {
  byWord: Map<string, PreparedGame[]>;
  fallback: PreparedGame[];
  all: PreparedGame[];
};

function prepareEspnIndex(games: EspnGame[]): PreparedEspnIndex {
  const byWord = new Map<string, PreparedGame[]>();
  const all: PreparedGame[] = [];
  const fallback: PreparedGame[] = [];
  const indexNeedle = (needle: string, pg: PreparedGame): boolean => {
    let indexed = false;
    const words = needle.trim().split(" ");
    for (const w of words) {
      if (w.length < 3 || GENERIC_TEAM_KEYS.has(w)) continue;
      let list = byWord.get(w);
      if (!list) {
        list = [];
        byWord.set(w, list);
      }
      if (list[list.length - 1] !== pg) list.push(pg);
      indexed = true;
    }
    return indexed;
  };
  for (const g of games) {
    const tokenNeedles: string[] = [];
    for (const tok of g.tokens) {
      const norm = normalizeForMatch(tok).trim();
      if (norm.length >= 4) tokenNeedles.push(` ${norm} `);
    }
    const homeNeedles: string[] = [];
    if (g.home) {
      for (const rawKey of g.home.keys) {
        const norm = normalizeForMatch(rawKey).trim();
        if (norm.length >= 3 && !GENERIC_TEAM_KEYS.has(norm)) homeNeedles.push(` ${norm} `);
      }
    }
    const awayNeedles: string[] = [];
    if (g.away) {
      for (const rawKey of g.away.keys) {
        const norm = normalizeForMatch(rawKey).trim();
        if (norm.length >= 3 && !GENERIC_TEAM_KEYS.has(norm)) awayNeedles.push(` ${norm} `);
      }
    }
    const pg: PreparedGame = { game: g, homeNeedles, awayNeedles, tokenNeedles };
    all.push(pg);
    let anyIndexed = false;
    for (const n of tokenNeedles) if (indexNeedle(n, pg)) anyIndexed = true;
    for (const n of homeNeedles) if (indexNeedle(n, pg)) anyIndexed = true;
    for (const n of awayNeedles) if (indexNeedle(n, pg)) anyIndexed = true;
    if (!anyIndexed) fallback.push(pg);
  }
  return { byWord, fallback, all };
}

function needlesMatchText(needles: string[], paddedHay: string): boolean {
  for (let i = 0; i < needles.length; i++) {
    if (paddedHay.includes(needles[i])) return true;
  }
  return false;
}

function matchEspnGame(feed: ParsedFeed, indexOrGames: PreparedEspnIndex | EspnGame[], nowMs = Date.now()): EspnGame | null {
  const index = Array.isArray(indexOrGames) ? prepareEspnIndex(indexOrGames) : indexOrGames;
  const combinedText = `${feed.rawTitle} ${feed.cleanTitle} ${feed.epgText || ""}`;
  const paddedHay = normalizeForMatch(combinedText);
  const allowAnySport = feed.sport === "streaming" || feed.sport === "other";
  const teamGroup = isTeamChannelGroup(feed.groupTitle);

  const candidates = new Set<PreparedGame>(index.fallback);
  const words = paddedHay.trim().split(" ");
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.length < 3) continue;
    const list = index.byWord.get(w);
    if (!list) continue;
    for (let j = 0; j < list.length; j++) {
      candidates.add(list[j]);
    }
  }

  let best: EspnGame | null = null;
  let bestScore = -1;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const pg of candidates) {
    const g = pg.game;
    if (!allowAnySport && g.sport !== feed.sport) continue;
    let score = 0;
    if (pg.tokenNeedles.length > 0) {
      if (!needlesMatchText(pg.tokenNeedles, paddedHay)) continue;
      score = 1;
    } else {
      if (!g.home || !g.away) continue;
      const homeHit = needlesMatchText(pg.homeNeedles, paddedHay);
      const awayHit = needlesMatchText(pg.awayNeedles, paddedHay);
      if (homeHit && awayHit) score = 2;
      else if (teamGroup && (homeHit || awayHit)) score = 1;
      else continue;
    }
    if (feed.parsedStartMs !== null && Math.abs(feed.parsedStartMs - g.startMs) > 36 * 3600 * 1000) continue;
    const distance = Math.abs((feed.parsedStartMs ?? nowMs) - g.startMs);
    if (score > bestScore || (score === bestScore && distance < bestDistance)) {
      best = g;
      bestScore = score;
      bestDistance = distance;
    }
  }
  return best;
}

function formatGroup(sport: SportKey, groupMode: string): string {
  if (groupMode === "single") return "Live Events";
  return `Live: ${SPORT_LABELS[sport]}`;
}

const MIN_TRAILING_GUIDE_COVERAGE_MS = 3 * 3600 * 1000;
const REFRESH_GAP_TRIGGER_MS = 2 * 3600 * 1000;

function buildMatchedProgrammes(
  guideId: string,
  title: string,
  game: EspnGame,
  platform: string,
  nowMs: number,
  leadHours = 6,
  afterHours = 1,
): Programme[] {
  const startMs = game.startMs;
  const endMs =
    game.state === "post" && game.endedAtMs
      ? Math.max(startMs + 1800 * 1000, game.endedAtMs)
      : game.state === "in" || game.state === "delayed" || game.isLive
        ? Math.max(startMs + eventDurationMs(game.sport), nowMs + 2 * 3600 * 1000)
        : startMs + eventDurationMs(game.sport);
  const preStartMs = startMs - Math.max(0, leadHours) * 3600 * 1000;
  const minCoverStopMs = nowMs + MIN_TRAILING_GUIDE_COVERAGE_MS;
  const postEndMs =
    afterHours > 0
      ? Math.max(endMs + afterHours * 3600 * 1000, minCoverStopMs)
      : endMs <= nowMs + REFRESH_GAP_TRIGGER_MS
        ? minCoverStopMs
        : endMs;

  const teamAliases: string[] = [];
  if (game.away) {
    for (const v of [game.away.displayName, game.away.shortDisplayName, game.away.name, game.away.abbreviation]) {
      if (v && !teamAliases.includes(v)) teamAliases.push(v);
    }
  }
  if (game.home) {
    for (const v of [game.home.displayName, game.home.shortDisplayName, game.home.name, game.home.abbreviation]) {
      if (v && !teamAliases.includes(v)) teamAliases.push(v);
    }
  }
  const bList = [...game.broadcasts];
  if (platform && !bList.some((b) => b.toLowerCase() === platform.toLowerCase())) {
    bList.push(platform);
  }
  const parts = [
    `${game.leagueLabel}: ${game.name}.`,
    game.venue ? `Venue: ${game.venue}.` : "",
    teamAliases.length > 0 ? `Teams: ${teamAliases.join(", ")}.` : "",
    bList.length > 0 ? `Broadcast: ${bList.join(", ")}.` : "",
  ].filter(Boolean);
  const desc = parts.join(" ");

  const progs: Programme[] = [];
  if (leadHours > 0) {
    progs.push({
      id: `${guideId}_${preStartMs}`,
      channelId: guideId,
      title: "Pregame: Standing by",
      start: new Date(preStartMs).toISOString(),
      stop: new Date(startMs).toISOString(),
      description: "Event coverage begins at the scheduled start time.",
    });
  }
  progs.push({
    id: `${guideId}_${startMs}`,
    channelId: guideId,
    title,
    start: new Date(startMs).toISOString(),
    stop: new Date(endMs).toISOString(),
    description: desc,
  });
  if (postEndMs > endMs) {
    progs.push({
      id: `${guideId}_${endMs}`,
      channelId: guideId,
      title: "Postgame & Replay: Coverage",
      start: new Date(endMs).toISOString(),
      stop: new Date(postEndMs).toISOString(),
      description: "Postgame and replay window.",
    });
  }
  return progs;
}

function buildFallbackProgrammes(
  guideId: string,
  title: string,
  sport: SportKey,
  platform: string,
  parsedStartMs: number | null,
  nowMs: number,
  leadHours = 6,
  afterHours = 1,
): Programme[] {
  const baseStart = parsedStartMs ?? nowMs - 1 * 3600 * 1000;
  const liveEnd = parsedStartMs ? parsedStartMs + feedEventDurationMs(sport, title) : nowMs + 3 * 3600 * 1000;
  const preStart = baseStart - Math.max(0, leadHours) * 3600 * 1000;
  const minCoverStopMs = nowMs + MIN_TRAILING_GUIDE_COVERAGE_MS;
  const postEnd =
    afterHours > 0
      ? Math.max(liveEnd + afterHours * 3600 * 1000, minCoverStopMs)
      : liveEnd <= nowMs + REFRESH_GAP_TRIGGER_MS
        ? minCoverStopMs
        : liveEnd;

  const sportName = SPORT_LABELS[sport];
  const descParts = [
    `${sportName}: ${title}.`,
    platform ? `Broadcast: ${platform}.` : "",
  ].filter(Boolean);
  const desc = descParts.join(" ");

  const progs: Programme[] = [];
  if (leadHours > 0) {
    progs.push({
      id: `${guideId}_pre`,
      channelId: guideId,
      title: "Pregame: Standing by",
      start: new Date(preStart).toISOString(),
      stop: new Date(baseStart).toISOString(),
      description: "Event coverage begins at the scheduled start time.",
    });
  }
  progs.push({
    id: `${guideId}_live`,
    channelId: guideId,
    title,
    start: new Date(baseStart).toISOString(),
    stop: new Date(liveEnd).toISOString(),
    description: desc,
  });
  if (postEnd > liveEnd) {
    progs.push({
      id: `${guideId}_post`,
      channelId: guideId,
      title: "Postgame & Replay: Coverage",
      start: new Date(liveEnd).toISOString(),
      stop: new Date(postEnd).toISOString(),
      description: "Postgame and replay window.",
    });
  }
  return progs;
}

const SHORT_EVENT_RE = /\b(?:tailgate|prelims?|early\s+prelims?|kickoff|buy[\s-]*in|pre[\s-]*show|warm[\s-]*up)\b/i;
const MAIN_CARD_PPV_RE = /\b(?:main\s+card|ppv|pay[\s-]*per[\s-]*view|wrestlemania)\b/i;

function feedEventDurationMs(sport: SportKey, title: string): number {
  if (SHORT_EVENT_RE.test(title) && !MAIN_CARD_PPV_RE.test(title)) {
    return 1.25 * 3600 * 1000;
  }
  if ((sport === "ufc" || sport === "boxing") && !MAIN_CARD_PPV_RE.test(title)) {
    return 3.0 * 3600 * 1000;
  }
  return eventDurationMs(sport);
}

function eventDurationMs(sport: SportKey): number {
  switch (sport) {
    case "soccer":
      return 2.5 * 3600 * 1000;
    case "ncaa":
      return 2.25 * 3600 * 1000;
    case "nba":
    case "wnba":
    case "nhl":
      return 2.5 * 3600 * 1000;
    case "nfl":
    case "mlb":
      return 3.25 * 3600 * 1000;
    case "ufc":
    case "boxing":
    case "motorsports":
    case "tennis":
    case "golf":
      return 4.0 * 3600 * 1000;
    default:
      return 2.5 * 3600 * 1000;
  }
}

const NAMED_EVENT_MATCHUP_RE = /\b(?:vs\.?|v\.?)\b|\s@\s/i;
const NAMED_EVENT_PPV_RE =
  /\b(?:ufc\s+\d+|fight\s+night|main\s+card|prelims|ppv|pay[\s-]*per[\s-]*view|boxing|wrestlemania|aew\s+[a-z0-9]|wwe\s+[a-z0-9]|glory\s+[a-z0-9]|bellator|pfl|grand\s+prix|live\s+event\s+\d+\s*[-:|]\s*\S|world\s+cup|semi[\s-]*final|quarter[\s-]*final|shoot\s*out|enduro\s+series)\b/i;

function isNamedLiveOrPpvEvent(feed: ParsedFeed): boolean {
  const text = `${feed.cleanTitle} ${feed.rawTitle}`;
  return NAMED_EVENT_MATCHUP_RE.test(text) || NAMED_EVENT_PPV_RE.test(text);
}

function passesFilterMode(
  feed: ParsedFeed,
  espn: EspnGame | null,
  filterMode: string,
  nowMs: number,
  leadHours = 6,
  afterHours = 1,
): boolean {
  const leadMs = Math.max(0, leadHours) * 3600 * 1000;
  const afterMs = Math.max(0, afterHours) * 3600 * 1000;

  if (espn !== null) {
    if (espn.isLive || espn.state === "in" || espn.state === "delayed") {
      return true;
    }
    if (espn.state === "post") {
      const endedAt = espn.endedAtMs ?? espn.startMs + eventDurationMs(espn.sport);
      return nowMs <= endedAt + afterMs;
    }
    return espn.startMs <= nowMs + leadMs && nowMs <= espn.startMs + eventDurationMs(espn.sport) + afterMs;
  }

  if (filterMode === "espn_only") {
    return false;
  }
  if (feed.parsedStartMs !== null) {
    return feed.parsedStartMs <= nowMs + leadMs && nowMs <= feed.parsedStartMs + feedEventDurationMs(feed.sport, `${feed.rawTitle} ${feed.cleanTitle}`) + afterMs;
  }
  if (filterMode === "espn_and_timestamped") {
    return false;
  }
  return isNamedLiveOrPpvEvent(feed);
}

type SourceStrategy = "combine" | "failover";

type M3uSourceEntry = {
  kind: "m3u";
  label: string;
  url: string;
  priority: number;
};

type XtreamSourceEntry = {
  kind: "xtream";
  label: string;
  server: string;
  username: string;
  password: string;
  output: "ts" | "m3u8";
  priority: number;
};

type EtherSourceEntry = {
  kind: "ether";
  id: string;
  label: string;
  providerKind: string;
  groups: EtherLiveTVGroup[];
  priority: number;
};

type SourceEntry = EtherSourceEntry | M3uSourceEntry | XtreamSourceEntry;

type CategoryRule = {
  sourceGroup: string;
  sourceGroupLower: string;
  targetCategory: string;
};

type ResolvedSourceConfig = {
  sourceStrategy: SourceStrategy;
  sources: SourceEntry[];
  sourcesSig: string;
  m3uSources: M3uSourceEntry[];
  xtreamSources: XtreamSourceEntry[];
  partialXtreamLabels: string[];
  categoryRules: CategoryRule[];
  selectedGroups: string[];
  manuallySelectedGroups: string[];
  autoSelectLiveGroups: boolean;
  usingAutoSelectedGroups: boolean;
  autoIncludeNewGroups: boolean;
  hideAdultGroups: boolean;
  hasAnySource: boolean;
};

const DISCOVERED_GROUPS_TTL_MS = 6 * 3600 * 1000;

function getGrantedEtherLiveTVSources(): EtherLiveTVSource[] {
  try {
    if (typeof ether === "undefined" || !ether?.livetv || typeof ether.livetv.sources !== "function") {
      return [];
    }
    const list = ether.livetv.sources();
    return Array.isArray(list) ? list.filter((s) => s && typeof s.id === "string" && s.id.trim()) : [];
  } catch {
    return [];
  }
}

function parseEtherLiveTVFeeds(
  src: EtherSourceEntry,
  nowMs: number,
  selectedGroups: string[],
  hideAdultGroups: boolean,
  marketScope: MarketScope = "all",
): { feeds: ParsedFeed[]; rawCount: number; sourceGroups: string[] } {
  const sourceGroups = src.groups.map((g) => g.name).filter(Boolean);
  if (selectedGroups.length === 0 || !ether?.livetv || typeof ether.livetv.channels !== "function") {
    return { feeds: [], rawCount: 0, sourceGroups };
  }
  const groupMatches = compileGroupMatcher(selectedGroups);
  const matchedGroupObjs = src.groups.filter(
    (g) =>
      g.name &&
      !(hideAdultGroups && (g.adult || isAdultGroup(g.name))) &&
      isGroupInMarketScope(g.name, marketScope) &&
      groupMatches(g.name),
  );
  const matchedGroups = matchedGroupObjs.map((g) => g.name);
  if (matchedGroups.length === 0) {
    return { feeds: [], rawCount: 0, sourceGroups };
  }
  const needsExcluded = matchedGroupObjs.some((g) => Boolean(g.excluded));
  const channels: EtherLiveTVChannel[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  while (true) {
    if (cursor) {
      if (seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
    }
    const raw = ether.livetv.channels(src.id, {
      groups: matchedGroups,
      includeExcluded: needsExcluded,
      limit: 200,
      cursor,
    });
    if (Array.isArray(raw)) {
      channels.push(...raw);
      break;
    }
    if (!raw || !Array.isArray(raw.channels)) break;
    channels.push(...raw.channels);
    const nextCursor = typeof raw.nextCursor === "string" ? raw.nextCursor.trim() : "";
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  const feeds: ParsedFeed[] = [];
  let rawCount = 0;
  for (const ch of channels) {
    if (ch?.enabled === false) continue;
    const streamRef = String(ch?.streamRef || "").trim();
    if (!streamRef.startsWith("livetv-ref://")) continue;
    const rawTitle = String(ch?.name || "").trim();
    if (!rawTitle) continue;
    const groupTitle = String(ch?.group || "Uncategorized").trim() || "Uncategorized";
    if (hideAdultGroups && (ch.adult || isAdultGroup(groupTitle))) continue;
    if (!isGroupInMarketScope(groupTitle, marketScope)) continue;
    if (!groupMatches(groupTitle)) continue;
    rawCount++;
    if (isPlaceholderOrNonLive(rawTitle, false)) continue;
    const cleanTitle = cleanEventTitle(rawTitle);
    if (isPlaceholderOrNonLive(cleanTitle, false)) continue;
    feeds.push({
      rawTitle,
      cleanTitle,
      groupTitle,
      tvgId: String(ch?.guideId || ""),
      streamId: String(ch?.id || ""),
      logo: String(ch?.logo || ""),
      url: streamRef,
      sport: classifySport(rawTitle, groupTitle),
      platform: detectPlatform(rawTitle, groupTitle),
      parsedStartMs: parseTitleTimestampMs(rawTitle, nowMs, groupTitle),
      sourceName: src.label,
    });
  }
  return { feeds, rawCount, sourceGroups };
}

function computeSourcesSig(sources: SourceEntry[]): string {
  const raw = sources
    .map((s) =>
      s.kind === "ether"
        ? `eth:${s.id}`
        : s.kind === "m3u"
          ? `m3u:${s.url}`
          : `xt:${s.server}|${s.username}`,
    )
    .join(";");
  return fnv1aHex(raw || "none");
}

function readAutoGroups(sourcesSig: string): string[] {
  const saved = readKvJsonStale<string[]>(`auto_groups_v1_${sourcesSig}`, 10 * 365 * 24 * 3600 * 1000, Date.now());
  return Array.isArray(saved) ? saved.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().toLowerCase()) : [];
}

const NON_LIVE_AUTO_GROUP_RE =
  /\b(replays?|24\/7|vod|movies?|cinema|series|kids|bambini|infantil|news|music|musica|documentar|entertainment|lifestyle|religion|shopping|weather|locals?|betting|radio|pluto|plex|tubi|xumo|stirr|samsung\s+tv|live\s+tv|videoclub|original|estrenos|mainstream\s+sports\s+networks|fight\s*club|teams)\b/i;
const LIVE_EVENT_GROUP_CUE_RE =
  /(?:\b(?:espn|disney|paramount|big10|sec|tsn|sportsnet\s*|sky\s+sports|sky\s+tennis|premier\s+league\s*)\+(?=$|[\s|:/)])|\b(?:events?|ppv|pay[\s-]*per[\s-]*view|ufc|mma|boxing|nfl|nba|nhl|mlb|mls|nwsl|wnba|ncaa|ncaaf|ncaam|ncaaw|epl|premier\s+league|champions\s+league|europa\s+league|la\s*liga|bundesliga|serie\s+a|ligue\s*1|fa\s+cup|efl|ifollow|world\s+cup|olympics?|f1|formula\s*1|motogp|nascar|indycar|tennis|golf|pga|dazn|peacock|max\s+sports|flo\s*(?:sports|hockey|football|racing)|acc\s+extra|kayo|stan\s+sport|triller|volleyball|snooker|pdc|matchroom|game\s+pass|league\s+pass|center\s+ice|multi\s*screen)\b|^live\s*\|)/i;

function isLikelyLiveEventGroup(groupName: string): boolean {
  const g = groupName.trim();
  if (!g) return false;
  if (isAdultGroup(g) || isNonLiveCategory(g) || NON_LIVE_AUTO_GROUP_RE.test(g)) return false;
  return LIVE_EVENT_GROUP_CUE_RE.test(g);
}

function updateKnownAndAutoGroups(
  sourcesSig: string,
  rawGroups: string[],
  autoIncludeNewGroups: boolean,
  hideAdultGroups: boolean,
  marketScope: MarketScope = "all",
): void {
  const nowMs = Date.now();
  const deduped = sortDiscoveredGroups(rawGroups, []);
  if (deduped.length > 0) {
    writeKvJson(`discovered_groups_v1_${sourcesSig}`, deduped, nowMs);
  }
  const knownKey = `known_groups_v1_${sourcesSig}`;
  const prevKnown = readKvJsonStale<string[]>(knownKey, 10 * 365 * 24 * 3600 * 1000, nowMs);
  const knownSet = new Set<string>(Array.isArray(prevKnown) ? prevKnown.map((g) => String(g).toLowerCase()) : []);
  if (Array.isArray(prevKnown) && autoIncludeNewGroups) {
    const newlyAdded: string[] = [];
    for (const g of deduped) {
      const low = g.toLowerCase();
      if (
        !knownSet.has(low) &&
        !(hideAdultGroups && isAdultGroup(g)) &&
        isGroupInMarketScope(g, marketScope) &&
        isLikelyLiveEventGroup(g)
      ) {
        newlyAdded.push(low);
      }
    }
    if (newlyAdded.length > 0) {
      const autoKey = `auto_groups_v1_${sourcesSig}`;
      const existingAuto = readAutoGroups(sourcesSig);
      const mergedAuto = Array.from(new Set([...existingAuto, ...newlyAdded]));
      writeKvJson(autoKey, mergedAuto, nowMs);
      memLineup = null;
    }
  }
  for (const g of deduped) {
    knownSet.add(g.toLowerCase());
  }
  if (knownSet.size > 0) {
    writeKvJson(knownKey, Array.from(knownSet), nowMs);
  }
}

function discoverGroupsForSources(cfg: ResolvedSourceConfig, nowMs: number, fastOnly: boolean): string[] {
  const etherDiscovered: string[] = [];
  for (const src of cfg.sources) {
    if (src.kind === "ether") {
      for (const g of src.groups) {
        if (g.name && !(cfg.hideAdultGroups && (g.adult || isAdultGroup(g.name)))) etherDiscovered.push(g.name);
      }
    }
  }
  const externalDiscovered: string[] = [];
  const hasExternal = cfg.m3uSources.length > 0 || cfg.xtreamSources.length > 0;
  const cacheKey = `discovered_groups_v1_${cfg.sourcesSig}`;
  const extKey = `external_groups_v1_${cfg.sourcesSig}`;
  if (hasExternal) {
    const extCached = fastOnly
      ? readKvJsonStale<string[]>(extKey, 7 * 24 * 3600 * 1000, nowMs)
      : readKvJson<string[]>(extKey, DISCOVERED_GROUPS_TTL_MS, nowMs);
    if (extCached && extCached.length > 0) {
      externalDiscovered.push(...extCached);
    } else if (fastOnly) {
      const firstXtream = cfg.xtreamSources[0];
      if (firstXtream) {
        try {
          externalDiscovered.push(...fetchXtreamCategoriesOnly(firstXtream.server, firstXtream.username, firstXtream.password, 600));
        } catch {
          // Ignore slow/unreachable source inside 2s /ether/options deadline.
        }
      }
      if (externalDiscovered.length === 0) {
        const cached = readKvJsonStale<string[]>(cacheKey, 7 * 24 * 3600 * 1000, nowMs);
        if (cached && cached.length > 0) {
          externalDiscovered.push(...cached);
        }
      }
    } else {
      for (const src of cfg.sources) {
        if (src.kind === "ether") continue;
        try {
          if (src.kind === "xtream") {
            externalDiscovered.push(...fetchXtreamCategoriesOnly(src.server, src.username, src.password));
          } else {
            externalDiscovered.push(...parseM3uFeeds(src.url, nowMs, [], cfg.hideAdultGroups).sourceGroups);
          }
        } catch {
          // Ignore failed or slow source during discovery.
        }
      }
      if (externalDiscovered.length > 0) {
        writeKvJson(extKey, sortDiscoveredGroups(externalDiscovered, []), nowMs);
      }
    }
  }
  const sorted = sortDiscoveredGroups([...etherDiscovered, ...externalDiscovered], cfg.selectedGroups);
  if (!fastOnly && sorted.length > 0) {
    writeKvJson(cacheKey, sorted, nowMs);
  }
  return sorted;
}

function scoreStreamResolution(name: string): number {
  const n = name.toLowerCase();
  let score = 100;
  if (/\b(2160p|4k|uhd)\b/i.test(n)) score = 400;
  else if (/\b(1080p|fhd|full\s*hd)\b/i.test(n)) score = 300;
  else if (/\b(720p|hd)\b/i.test(n)) score = 200;
  else if (/\b(480p|360p|sd)\b/i.test(n)) score = 0;

  if (/\b(60fps|50fps)\b/i.test(n)) score += 20;
  if (/\b(hevc|h\.?265)\b/i.test(n)) score += 10;
  if (/\b(hdr10\+?|hdr|dv|dolby\s*vision)\b/i.test(n)) score += 8;
  if (/\braw\b/i.test(n)) score += 5;
  if (/\b(backup|alt)\b/i.test(n)) score -= 30;
  return score;
}

function formatQualityBadge(name: string): string {
  const tags: string[] = [];
  if (/\b(2160p|4k|uhd)\b/i.test(name)) tags.push("4K");
  else if (/\b(1080p|fhd|full\s*hd)\b/i.test(name)) tags.push("FHD");
  else if (/\b(720p|hd)\b/i.test(name)) tags.push("HD");
  else if (/\b(480p|360p|sd)\b/i.test(name)) tags.push("SD");
  if (/\b(60fps|50fps)\b/i.test(name)) tags.push(name.match(/\b(60fps|50fps)\b/i)?.[1].toLowerCase() || "60fps");
  if (/\b(hevc|h\.?265)\b/i.test(name)) tags.push("HEVC");
  if (/\b(hdr10\+?|hdr|dv|dolby\s*vision)\b/i.test(name)) tags.push("HDR");
  return tags.join(" ");
}

function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  return /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:[/?#]|$)/i.test(trimmed);
}

function extractStreamHostname(raw: string): string | undefined {
  const trimmed = String(raw || "").trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  const schemeMatch = /^https?:\/\/([^/?#]+)/i.exec(trimmed);
  if (!schemeMatch) return undefined;
  let authority = schemeMatch[1];
  const atIdx = authority.lastIndexOf("@");
  if (atIdx >= 0) authority = authority.slice(atIdx + 1);
  if (!authority) return undefined;
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx <= 1) return undefined;
    const rest = authority.slice(closeIdx + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return undefined;
    const ipv6 = authority.slice(1, closeIdx);
    return /^[0-9a-f:.]+$/i.test(ipv6) ? ipv6.toLowerCase() : undefined;
  }
  const colonIdx = authority.indexOf(":");
  let host = authority;
  if (colonIdx >= 0) {
    const port = authority.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(port)) return undefined;
    host = authority.slice(0, colonIdx);
  }
  if (!host || host.startsWith(".") || host.endsWith(".") || host.includes("..")) return undefined;
  if (!/^[a-z0-9.-]+$/i.test(host)) return undefined;
  return host.toLowerCase();
}

function parsePriorityNum(v: unknown, fallback: number): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const n = parseFloat(String(v ?? "").trim());
  return Number.isFinite(n) ? n : fallback;
}

function resolveTargetCategory(
  groupTitle: string,
  categoryRules: CategoryRule[],
  effectiveSport: SportKey,
  groupMode: string,
  listingCategory?: string,
): string {
  if (groupMode === "single") return "Live Events";
  if (groupMode === "by_sport") {
    return listingCategory ? `Live: ${listingCategory}` : formatGroup(effectiveSport, groupMode);
  }
  const gl = groupTitle.trim().toLowerCase();
  if (gl && categoryRules.length > 0) {
    let bestTarget = "";
    let bestScore = -1;
    for (const rule of categoryRules) {
      if (gl === rule.sourceGroupLower) {
        if (rule.targetCategory) return rule.targetCategory;
        bestScore = 2;
      } else if (gl.includes(rule.sourceGroupLower) && bestScore < 1) {
        bestScore = 1;
        bestTarget = rule.targetCategory;
      }
    }
    if (bestTarget) return bestTarget;
  }
  return groupTitle.trim() || listingCategory || "Live Events";
}

function parseConfigureSettings(req: Request): Record<string, unknown> {
  let bodyObj: Record<string, unknown> | null = null;
  if (typeof req.body === "string" && req.body.trim()) {
    try {
      const parsed = JSON.parse(req.body);
      if (parsed && typeof parsed === "object") bodyObj = parsed as Record<string, unknown>;
    } catch {
      // Ignore malformed JSON body.
    }
  } else if (req.body && typeof req.body === "object") {
    bodyObj = req.body as Record<string, unknown>;
  }
  if (bodyObj) {
    const nested = bodyObj.settings;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      return nested as Record<string, unknown>;
    }
    return bodyObj;
  }
  if (req.settings && typeof req.settings === "object") {
    return req.settings;
  }
  return {};
}

function readIncomingStr(
  incoming: Record<string, unknown>,
  req: Request,
  key: string,
  fallback = "",
): string {
  if (key in incoming) {
    const v = incoming[key];
    return typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
  }
  return getSetting(req, key, fallback);
}

function resolveSourceConfig(req: Request): ResolvedSourceConfig {
  const rawStrategy = getSetting(req, "sourceStrategy", "combine");
  const sourceStrategy: SourceStrategy = rawStrategy === "failover" ? "failover" : "combine";

  const m3uBasePrio = parsePriorityNum(getSetting(req, "m3uPriority", "2"), 2);
  const m3uSources: M3uSourceEntry[] = [];
  const seenM3uUrls = new Set<string>();
  const legacyM3uUrl = getSetting(req, "m3uUrl");
  if (legacyM3uUrl && !seenM3uUrls.has(legacyM3uUrl)) {
    seenM3uUrls.add(legacyM3uUrl);
    m3uSources.push({ kind: "m3u", label: "M3U #1", url: legacyM3uUrl, priority: m3uBasePrio });
  }
  const m3uList = getRawListSetting(req, "m3uUrls");
  m3uList.forEach((rawUrl) => {
    const url = rawUrl.trim();
    if (!url || seenM3uUrls.has(url)) return;
    seenM3uUrls.add(url);
    m3uSources.push({
      kind: "m3u",
      label: `M3U #${m3uSources.length + 1}`,
      url,
      priority: m3uBasePrio + m3uSources.length,
    });
  });

  const xtreamSources: XtreamSourceEntry[] = [];
  const partialXtreamLabels: string[] = [];
  const primaryServer = normalizeBaseUrl(getSetting(req, "xtreamServer"));
  const primaryUser = getSetting(req, "xtreamUsername");
  const primaryPass = getSecret(req, "xtreamPassword");
  const primaryOut: "ts" | "m3u8" = getSetting(req, "xtreamOutput", "m3u8") === "ts" ? "ts" : "m3u8";
  const primaryPrio = parsePriorityNum(getSetting(req, "xtreamPriority", "1"), 1);

  if (primaryServer && primaryUser && primaryPass) {
    xtreamSources.push({
      kind: "xtream",
      label: "Primary Xtream",
      server: primaryServer,
      username: primaryUser,
      password: primaryPass,
      output: primaryOut,
      priority: primaryPrio,
    });
  } else if (primaryServer || primaryUser || primaryPass) {
    partialXtreamLabels.push("Primary Xtream");
  }

  const backupServer = normalizeBaseUrl(getSetting(req, "backupXtreamServer"));
  const backupUser = getSetting(req, "backupXtreamUsername");
  const backupPass = getSecret(req, "backupXtreamPassword");
  const backupOut: "ts" | "m3u8" = getSetting(req, "backupXtreamOutput", "m3u8") === "ts" ? "ts" : "m3u8";
  const backupPrio = parsePriorityNum(getSetting(req, "backupXtreamPriority", String(primaryPrio + 2)), primaryPrio + 2);

  if (backupServer && backupUser && backupPass) {
    xtreamSources.push({
      kind: "xtream",
      label: "Backup Xtream",
      server: backupServer,
      username: backupUser,
      password: backupPass,
      output: backupOut,
      priority: backupPrio,
    });
  } else if (backupServer || backupUser || backupPass) {
    partialXtreamLabels.push("Backup Xtream");
  }

  const backupEntries = getRawListSetting(req, "backupXtreamServers");
  backupEntries.forEach((rawEntry, idx) => {
    const entry = rawEntry.trim();
    if (!entry) return;
    let server = "";
    let username = "";
    let password = "";
    let output: "ts" | "m3u8" = "m3u8";
    if (entry.includes("|")) {
      const parts = entry.split("|").map((p) => p.trim());
      server = normalizeBaseUrl(parts[0] || "");
      username = parts[1] || "";
      password = parts[2] || "";
      if (parts[3] === "ts" || parts[3] === "m3u8") output = parts[3];
    } else {
      const m = entry.match(/^(https?:\/\/)([^:@\s]+):([^@\s]+)@(.+)$/i);
      if (m) {
        server = normalizeBaseUrl(`${m[1]}${m[4]}`);
        username = decodeURIComponent(m[2]);
        password = decodeURIComponent(m[3]);
      }
    }
    if (server && username && password) {
      xtreamSources.push({
        kind: "xtream",
        label: `Backup Xtream #${idx + 1}`,
        server,
        username,
        password,
        output,
        priority: primaryPrio + idx + 1,
      });
    } else {
      partialXtreamLabels.push(`Backup Xtream #${idx + 1}`);
    }
  });

  const etherSources: EtherSourceEntry[] = getGrantedEtherLiveTVSources().map((s, idx) => ({
    kind: "ether",
    id: s.id,
    label: s.name || s.id,
    providerKind: s.kind || "iptv",
    groups: Array.isArray(s.groups) ? s.groups : [],
    priority: typeof s.priority === "number" && s.priority > 0 ? s.priority : idx + 1,
  }));

  const sources: SourceEntry[] = [...etherSources, ...m3uSources, ...xtreamSources].sort(
    (a, b) => a.priority - b.priority,
  );

  const categoryRules: CategoryRule[] = [];
  const mappingEntries = getRawListSetting(req, "categoryMappings");
  for (const entry of mappingEntries) {
    const arrowIdx = entry.indexOf("=>");
    const sourceGroup = (arrowIdx >= 0 ? entry.slice(0, arrowIdx) : entry).trim();
    const targetCategory = (arrowIdx >= 0 ? entry.slice(arrowIdx + 2) : "").trim();
    if (!sourceGroup) continue;
    categoryRules.push({
      sourceGroup,
      sourceGroupLower: sourceGroup.toLowerCase(),
      targetCategory,
    });
  }

  const sourcesSig = computeSourcesSig(sources);
  const marketScope = normalizeMarketScope(getSetting(req, "marketScope", "all"));
  const autoSelectLiveGroups = getBoolSetting(req, "autoSelectLiveGroups", true);
  const autoIncludeNewGroups = getBoolSetting(req, "autoIncludeNewGroups", false);
  const hideAdultGroups = getBoolSetting(req, "hideAdultGroups", true);

  const selectedSet = new Set<string>();
  for (const g of getStringArraySetting(req, "selectedGroups")) {
    selectedSet.add(g);
  }
  for (const r of categoryRules) {
    selectedSet.add(r.sourceGroupLower);
  }
  const manuallySelectedGroups = Array.from(selectedSet);
  const usingAutoSelectedGroups = selectedSet.size === 0 && autoSelectLiveGroups;
  if (usingAutoSelectedGroups) {
    const nowMs = Date.now();
    for (const src of etherSources) {
      for (const g of src.groups) {
        if (
          g.name &&
          !(hideAdultGroups && (g.adult || isAdultGroup(g.name))) &&
          isGroupInMarketScope(g.name, marketScope) &&
          isLikelyLiveEventGroup(g.name)
        ) {
          selectedSet.add(g.name);
        }
      }
    }
    const cachedGroups = readKvJsonStale<string[]>(
      `discovered_groups_v1_${sourcesSig}`,
      7 * 24 * 3600 * 1000,
      nowMs,
    );
    if (Array.isArray(cachedGroups)) {
      for (const g of cachedGroups) {
        if (
          g &&
          !(hideAdultGroups && isAdultGroup(g)) &&
          isGroupInMarketScope(g, marketScope) &&
          isLikelyLiveEventGroup(g)
        ) {
          selectedSet.add(g);
        }
      }
    }
  }
  if (autoIncludeNewGroups) {
    for (const a of readAutoGroups(sourcesSig)) {
      selectedSet.add(a);
    }
  }
  const selectedGroups = Array.from(selectedSet);

  return {
    sourceStrategy,
    sources,
    sourcesSig,
    m3uSources,
    xtreamSources,
    partialXtreamLabels,
    categoryRules,
    selectedGroups,
    manuallySelectedGroups,
    autoSelectLiveGroups,
    usingAutoSelectedGroups,
    autoIncludeNewGroups,
    hideAdultGroups,
    hasAnySource: sources.length > 0,
  };
}

function computeLineupCacheKey(req: Request, cfg?: ResolvedSourceConfig): string {
  const resolved = cfg || resolveSourceConfig(req);
  const startNo = parseInt(getSetting(req, "startChannel", "1001"), 10) || 1001;
  const rawGroupMode = getSetting(req, "groupMode", "source");
  const groupMode = rawGroupMode === "single" || rawGroupMode === "by_sport" ? rawGroupMode : "source";
  const filterMode = normalizeFilterMode(getSetting(req, "filterMode", "active_events"));
  const marketScope = normalizeMarketScope(getSetting(req, "marketScope", "all"));
  const eventDedupeMode = normalizeEventDedupeMode(getSetting(req, "eventDedupeMode", "merge_all"));
  const leadHours = getClampedNumberSetting(req, "eventLeadHours", 6, 0, 72);
  const afterHours = getClampedNumberSetting(req, "eventAfterHours", 1, 0, 24);
  const sourceSig = resolved.sources
    .map((s) =>
      s.kind === "ether"
        ? `eth:${s.priority}:${s.id}:${s.groups.length}`
        : s.kind === "m3u"
          ? `m3u:${s.priority}:${s.url}`
          : `xt:${s.priority}:${s.server}|${s.username}|${s.output}`,
    )
    .join(";");
  const rulesSig = resolved.categoryRules.map((r) => `${r.sourceGroupLower}=>${r.targetCategory}`).join(",");
  const manualGroupSig = resolved.manuallySelectedGroups.join(",");
  const activeGroupSig = resolved.usingAutoSelectedGroups
    ? `auto:${resolved.sources
        .filter((s): s is EtherSourceEntry => s.kind === "ether")
        .flatMap((s) =>
          s.groups.map((g) => `${s.id}:${g.name}:${g.excluded ? "1" : "0"}:${g.adult ? "1" : "0"}`),
        )
        .sort()
        .join(",")}`
    : resolved.selectedGroups.join(",");
  const groupSig = `${activeGroupSig}|manual:${manualGroupSig}|${rulesSig}|${resolved.hideAdultGroups ? "1" : "0"}|${resolved.autoIncludeNewGroups ? "1" : "0"}|${resolved.autoSelectLiveGroups ? "1" : "0"}`;
  return `lineup_v33_${getSetting(req, "tickarrMode", "on") === "on" ? "1" : "0"}_${fnv1aHex(`${resolved.sourceStrategy}|${sourceSig}|${groupSig}|${startNo}|${groupMode}|${filterMode}|${marketScope}|${eventDedupeMode}|${leadHours}|${afterHours}`)}`;
}

function espnGameToLiveEvent(g: EspnGame, nowMs: number): StoredLiveEvent["event"] {
  const safeLeagueId = g.leagueId.replace(/[^a-zA-Z0-9._-]/g, "_") || "live";
  const safeGameId = g.id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const isPost = g.state === "post";
  const isLive = !isPost && Boolean(g.isLive || g.state === "in" || g.state === "delayed");
  const showScore = isLive || isPost;
  const mkCompetitor = (
    team: EspnTeamInfo,
    isHome: boolean,
    score: string | undefined,
    winner: boolean | undefined,
  ): LiveEventCompetitorOut => {
    const slug = team.abbreviation || team.shortDisplayName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    return {
      id: `${safeLeagueId}:${slug || (isHome ? "home" : "away")}`,
      name: team.displayName || team.shortDisplayName || team.name,
      short: team.shortDisplayName || undefined,
      abbr: team.abbreviation || undefined,
      logo: team.logo || undefined,
      score: showScore && score !== undefined && score !== "" ? score : undefined,
      home: isHome,
      winner: Boolean(winner),
    };
  };

  const terms: string[] = [];
  const seen = new Set<string>();
  for (const raw of [g.name, `${g.leagueLabel}: ${g.name}`, g.away?.displayName || "", g.home?.displayName || ""]) {
    const clean = raw.trim();
    if (!clean) continue;
    const low = clean.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      terms.push(clean);
    }
  }

  return {
    id: `espn_${safeLeagueId}_${safeGameId}`,
    feed: "events",
    category: "sports",
    league: {
      id: g.leagueId,
      name: g.leagueLabel,
      abbr: g.leagueLabel.length <= 8 ? g.leagueLabel : g.leagueId.toUpperCase(),
    },
    title: g.name,
    start: new Date(g.startMs).toISOString(),
    status: {
      state: isPost ? "post" : g.state === "in" || g.state === "delayed" ? g.state : isLive ? "in" : "pre",
      detail: (() => {
        const base = g.shortDetail || (isPost ? "Final" : isLive ? "Live" : "");
        const net = g.broadcasts.length > 0 ? g.broadcasts.slice(0, 2).join(" / ") : "";
        return net ? (base ? `${base} · ${net}` : net) : base || undefined;
      })(),
    },
    competitors:
      g.away && g.home
        ? [
            mkCompetitor(g.away, false, g.awayScore, g.awayWinner),
            mkCompetitor(g.home, true, g.homeScore, g.homeWinner),
          ]
        : [],
    venue: g.venue || undefined,
    broadcasts: g.broadcasts.length > 0 ? g.broadcasts.map((name) => ({ name, kind: "tv" })) : undefined,
    matchHints: {
      terms: terms.length > 0 ? terms : [g.name],
      callsigns: g.broadcasts.length > 0 ? g.broadcasts : undefined,
    },
    updatedAt: new Date(nowMs).toISOString(),
  };
}

type RefreshTrace = { started: number; elapsed: number; stage: string; steps: { id: string; line: string }[]; errors?: string[] };
function traceRefresh(key: string, started: number) {
  const info: RefreshTrace = { started, elapsed: 0, stage: "", steps: [] };
  const mark = (stage: string) => {
    const elapsed = Math.max(0, Date.now() - started);
    if (info.stage) info.steps.push({ id: String(info.steps.length), line: info.stage + " · " + (elapsed - info.elapsed) + " ms" });
    info.stage = stage;
    info.elapsed = elapsed;
    try { (ether as any).log?.("info", "Sports refresh: " + stage, { elapsedMs: elapsed }); } catch { /* diagnostics are optional */ }
  };
  const flush = (errors?: string[]) => {
    const elapsed = Math.max(0, Date.now() - started);
    info.elapsed = elapsed;
    if (errors && errors.length > 0) info.errors = errors.slice(0, 8);
    writeKvJson("timing_" + key, info, Date.now());
  };
  return { mark, flush };
}
const UNMATCHED_STALE_TTL_MS = 24 * 3600 * 1000;
const UNMATCHED_MAX_AGE_MS = 8 * 3600 * 1000;
const UNMATCHED_SOLO_TIME_MAX_AGE_MS = 14 * 3600 * 1000;
const UNMATCHED_MAX_ENTRIES = 2000;

type SeenUnmatchedEntry = { firstSeen: number; lastSeen: number };

function getLineup(req: Request, bypassCache = false, opts?: { bypassEspn?: boolean }): LineupResult {
  const cfg = resolveSourceConfig(req);
  const {
    sourceStrategy,
    sources,
    sourcesSig,
    categoryRules,
    selectedGroups,
    manuallySelectedGroups,
    usingAutoSelectedGroups,
    autoIncludeNewGroups,
    hideAdultGroups,
    hasAnySource,
  } = cfg;

  if (!hasAnySource) {
    return { channels: [], espnMatchedCount: 0, rawFeedCount: 0, sourceGroups: [] };
  }
  const startNo = parseInt(getSetting(req, "startChannel", "1001"), 10) || 1001;
  const rawGroupMode = getSetting(req, "groupMode", "source");
  const groupMode = rawGroupMode === "single" || rawGroupMode === "by_sport" ? rawGroupMode : "source";
  const filterMode = normalizeFilterMode(getSetting(req, "filterMode", "active_events"));
  const marketScope = normalizeMarketScope(getSetting(req, "marketScope", "all"));
  const eventDedupeMode = normalizeEventDedupeMode(getSetting(req, "eventDedupeMode", "merge_all"));
  const leadHours = getClampedNumberSetting(req, "eventLeadHours", 6, 0, 72);
  const afterHours = getClampedNumberSetting(req, "eventAfterHours", 1, 0, 24);
  const nowMs = Date.now();
  const cacheKey = computeLineupCacheKey(req, cfg);

  if (!bypassCache && memLineup && memLineup.key === cacheKey && nowMs - memLineup.storedAt < LINEUP_TTL_MS) {
    return memLineup.value;
  }
  if (!bypassCache) {
    const cached = readKvJson<LineupResult>(cacheKey, LINEUP_TTL_MS, nowMs);
    if (cached) {
      memLineup = { key: cacheKey, storedAt: nowMs, value: cached };
      return cached;
    }
  }

  const { mark, flush } = traceRefresh(cacheKey, nowMs);
  mark("Provider loading");
  const prior = readKvJsonStale<LineupResult>(cacheKey, 30 * 60_000, nowMs);
  const sourceErrors: string[] = [];
  try {
    const fresh = refreshLineup();
    mark("Lineup cache");
    if (!fresh.channels.length && prior?.channels.length && !bypassCache) {
      mark("Empty response — using cached lineup");
      flush(sourceErrors);
      return prior;
    }
    if (fresh.channels.length) {
      memLineup = { key: cacheKey, storedAt: nowMs, value: fresh };
      writeKvJson(cacheKey, fresh, nowMs);
    }
    mark("Complete: " + fresh.channels.length + " channels");
    flush(sourceErrors);
    return fresh;
  } catch (error) {
    mark(!bypassCache && prior?.channels.length ? "Failed — using cached lineup" : "Failed");
    flush(sourceErrors.length > 0 ? sourceErrors : [sanitizeErrorText(error)]);
    if (!bypassCache && prior?.channels.length) return prior;
    throw error;
  }

  function refreshLineup(): LineupResult {
  const feeds: ParsedFeed[] = [];
  let rawCount = 0;
  const rawSourceGroups: string[] = [];
  const externalSourceGroups: string[] = [];
  const autoCandidateGroups: string[] = [];
  let anySucceeded = false;

  for (let srcIdx = 0; srcIdx < sources.length; srcIdx++) {
    const src = sources[srcIdx];
    try {
      if (src.kind === "ether") {
        mark(`Ether IPTV (${src.label})`);
        const res = parseEtherLiveTVFeeds(src, nowMs, selectedGroups, hideAdultGroups, marketScope);
        for (let i = 0; i < res.feeds.length; i++) {
          const f = res.feeds[i];
          f.sourcePriority = src.priority;
          f.sourceIndex = srcIdx;
          feeds.push(f);
        }
        anySucceeded = true;
        rawCount += res.rawCount;
        for (let i = 0; i < res.sourceGroups.length; i++) rawSourceGroups.push(res.sourceGroups[i]);
        for (const g of src.groups) {
          if (g.name && !g.excluded && !(hideAdultGroups && (g.adult || isAdultGroup(g.name)))) autoCandidateGroups.push(g.name);
        }
        if (sourceStrategy === "failover" && (res.feeds.length > 0 || (!usingAutoSelectedGroups && selectedGroups.length === 0 && res.sourceGroups.length > 0))) {
          break;
        }
      } else if (src.kind === "m3u") {
        mark(`M3U (${src.label})`);
        const res = parseM3uFeeds(src.url, nowMs, usingAutoSelectedGroups ? [] : selectedGroups, hideAdultGroups, 55000, marketScope, usingAutoSelectedGroups);
        for (let i = 0; i < res.feeds.length; i++) {
          const f = res.feeds[i];
          f.sourcePriority = src.priority;
          f.sourceIndex = srcIdx;
          feeds.push(f);
        }
        anySucceeded = true;
        rawCount += res.rawCount;
        for (let i = 0; i < res.sourceGroups.length; i++) {
          rawSourceGroups.push(res.sourceGroups[i]);
          externalSourceGroups.push(res.sourceGroups[i]);
          autoCandidateGroups.push(res.sourceGroups[i]);
        }
        if (sourceStrategy === "failover" && (res.feeds.length > 0 || (!usingAutoSelectedGroups && selectedGroups.length === 0 && res.sourceGroups.length > 0))) {
          break;
        }
      } else {
        mark(`Xtream (${src.label})`);
        const res = parseXtreamFeeds(
          src.server,
          src.username,
          src.password,
          src.output,
          nowMs,
          usingAutoSelectedGroups ? [] : selectedGroups,
          mark,
          hideAdultGroups,
          marketScope,
          usingAutoSelectedGroups,
        );
        for (let i = 0; i < res.feeds.length; i++) {
          const f = res.feeds[i];
          f.sourcePriority = src.priority;
          f.sourceIndex = srcIdx;
          feeds.push(f);
        }
        anySucceeded = true;
        rawCount += res.rawCount;
        for (let i = 0; i < res.sourceGroups.length; i++) {
          rawSourceGroups.push(res.sourceGroups[i]);
          externalSourceGroups.push(res.sourceGroups[i]);
          autoCandidateGroups.push(res.sourceGroups[i]);
        }
        if (sourceStrategy === "failover" && (res.feeds.length > 0 || (!usingAutoSelectedGroups && selectedGroups.length === 0 && res.sourceGroups.length > 0))) {
          break;
        }
      }
    } catch (e) {
      sourceErrors.push(`${src.label}: ${sanitizeErrorText(e)}`);
    }
  }

  if (!anySucceeded && sourceErrors.length > 0) {
    throw new Error(sourceErrors.join("; "));
  }

  updateKnownAndAutoGroups(sourcesSig, autoCandidateGroups, autoIncludeNewGroups, hideAdultGroups, marketScope);
  if (externalSourceGroups.length > 0) {
    writeKvJson(`external_groups_v1_${sourcesSig}`, sortDiscoveredGroups(externalSourceGroups, []), nowMs);
  }
  const sourceGroups = sortDiscoveredGroups(rawSourceGroups, selectedGroups);
  const bypassEspn = Boolean(opts?.bypassEspn);
  const tickarrEnabled = getSetting(req, "tickarrMode", "on") === "on";
  mark("ESPN & Tickarr schedules");
  const { espnBase, tickarrGames } =
    feeds.length > 0 ? loadSchedules(nowMs, tickarrEnabled, bypassEspn) : { espnBase: [], tickarrGames: [] };
  const espnGames = espnBase.concat(tickarrGames);
  const espnIndex = prepareEspnIndex(espnGames);
  mark("Team artwork");
  const teamLogos = feeds.length > 0 ? loadEspnTeamLogos(nowMs, bypassEspn) : [];

  mark("Matching and guide generation");
  const rawSeenUnmatched =
    readKvJsonStale<Record<string, SeenUnmatchedEntry | number>>("seen_unmatched_v1", 7 * 24 * 3600 * 1000, nowMs) || {};
  const seenUnmatched: Record<string, SeenUnmatchedEntry> = {};
  let seenUnmatchedDirty = false;
  for (const [k, raw] of Object.entries(rawSeenUnmatched)) {
    const entry =
      typeof raw === "number"
        ? { firstSeen: raw, lastSeen: raw }
        : raw && typeof raw.firstSeen === "number" && typeof raw.lastSeen === "number"
          ? { firstSeen: raw.firstSeen, lastSeen: raw.lastSeen }
          : null;
    if (entry && nowMs - entry.lastSeen <= UNMATCHED_STALE_TTL_MS) {
      seenUnmatched[k] = entry;
    } else {
      seenUnmatchedDirty = true;
    }
  }
  const byBaseId = new Map<string, EventChannel[]>();
  const ordered: EventChannel[] = [];
  let espnMatchedCount = 0;

  for (const feed of feeds) {
    const espn = matchEspnGame(feed, espnIndex, nowMs);
    if (!isFeedInMarketScope(feed, espn, marketScope)) {
      continue;
    }
    if (!passesFilterMode(feed, espn, filterMode, nowMs, leadHours, afterHours)) {
      continue;
    }
    // Auto-expire undated unmatched slots (> 8h) and dateless solo-time slots (> 14h)
    // while retaining firstSeen as long as the provider still lists the slot, so dead
    // placeholders do not resurrect every 24h or roll over to a second day.
    if (!espn && (feed.parsedStartMs === null || !hasExplicitCalendarDate(feed.rawTitle))) {
      const maxAgeMs = feed.parsedStartMs === null ? UNMATCHED_MAX_AGE_MS : UNMATCHED_SOLO_TIME_MAX_AGE_MS;
      const slotKey = fnv1aHex(`${feed.url}|${feed.rawTitle}`);
      const existing = seenUnmatched[slotKey];
      if (!existing) {
        seenUnmatched[slotKey] = { firstSeen: nowMs, lastSeen: nowMs };
        seenUnmatchedDirty = true;
      } else {
        existing.lastSeen = nowMs;
        seenUnmatchedDirty = true;
        if (nowMs - existing.firstSeen > maxAgeMs) {
          continue;
        }
      }
    }

    const dedupeBasis = espn
      ? `${espn.leagueId}|espn_${espn.id}`
      : `${feed.sport}|${normalizeEventDedupeKey(feed)}`;
    const baseId = `evt_${fnv1aHex(dedupeBasis)}`;
    const srcIdx = feed.sourceIndex ?? 0;
    const slots = byBaseId.get(baseId);
    const effectiveSport = espn ? espn.sport : feed.sport;
    const targetGroup = resolveTargetCategory(
      feed.groupTitle,
      categoryRules,
      effectiveSport,
      groupMode,
    );

    const streamName = feed.platform ? `${feed.platform}: ${feed.rawTitle}` : feed.rawTitle;
    const candidate: StreamCandidate = {
      name: streamName,
      rawTitle: feed.rawTitle,
      url: feed.url,
      sourceName: feed.sourceName,
      sourcePriority: feed.sourcePriority ?? 999,
      sourceIndex: srcIdx,
      targetGroup,
    };

    if (slots && slots.length > 0) {
      if (eventDedupeMode === "merge_all") {
        const target = slots[0];
        if (!target.streams.some((s) => s.url === feed.url)) {
          target.streams.push(candidate);
        }
        target.sourcesSeen?.add(srcIdx);
        continue;
      }
      // cross_source: merge into the first slot that does not yet have a stream from srcIdx.
      const availableSlot = slots.find((s) => !s.sourcesSeen?.has(srcIdx));
      if (availableSlot) {
        if (!availableSlot.streams.some((s) => s.url === feed.url)) {
          availableSlot.streams.push(candidate);
        }
        availableSlot.sourcesSeen?.add(srcIdx);
        continue;
      }
    }

    const slotIdx = slots ? slots.length : 0;
    const id = eventDedupeMode === "merge_all" || slotIdx === 0
      ? baseId
      : `evt_${fnv1aHex(`${dedupeBasis}|slot|${slotIdx}`)}`;

    const title = espn ? espn.leagueLabel + ": " + espn.name : feed.cleanTitle;
    const guideId = espn ? `espn.${espn.leagueId}.${espn.id}` : id;
    const logo = resolveLogo(feed, title, effectiveSport, espn, teamLogos);
    const programmes = espn
      ? buildMatchedProgrammes(guideId, title, espn, feed.platform, nowMs, leadHours, afterHours)
      : buildFallbackProgrammes(guideId, title, effectiveSport, feed.platform, feed.parsedStartMs, nowMs, leadHours, afterHours);

    if (espn) espnMatchedCount++;

    const chStartMs = espn ? espn.startMs : (feed.parsedStartMs ?? nowMs);
    const chIsLive = espn
      ? Boolean(espn.isLive)
      : chStartMs <= nowMs && chStartMs + feedEventDurationMs(effectiveSport, title) >= nowMs;
    const chStatusDetail = espn?.statusDetail || (chIsLive ? "Live" : new Date(chStartMs).toUTCString().slice(17, 22) + " UTC");

    const uniqueTerms = (...vals: string[]): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const v of vals) {
        const clean = v.trim();
        if (!clean) continue;
        const low = clean.toLowerCase();
        if (!seen.has(low)) {
          seen.add(low);
          out.push(clean);
        }
      }
      return out;
    };

    const leagueAbbrFor = (leagueId: string, leagueLabel: string): string =>
      leagueLabel.length <= 8 ? leagueLabel : leagueId.toUpperCase();

    const buildCompetitor = (
      team: EspnTeamInfo,
      leagueId: string,
      isHome: boolean,
      score: string | undefined,
      winner: boolean | undefined,
    ): LiveEventCompetitorOut => {
      const slug = team.abbreviation || team.shortDisplayName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      return {
        id: `${leagueId}:${slug || (isHome ? "home" : "away")}`,
        name: team.displayName || team.shortDisplayName || team.name,
        short: team.shortDisplayName || undefined,
        abbr: team.abbreviation || undefined,
        logo: team.logo || undefined,
        score: chIsLive && score ? score : undefined,
        home: isHome,
        winner: Boolean(winner),
      };
    };

    const liveMeta: EventLiveMeta = espn
      ? {
          espnGameId: espn.id,
          leagueId: espn.leagueId,
          leagueName: espn.leagueLabel,
          leagueAbbr: leagueAbbrFor(espn.leagueId, espn.leagueLabel),
          state: espn.state === "in" || espn.state === "delayed" ? espn.state : chIsLive ? "in" : "pre",
          detail: espn.shortDetail || (chIsLive ? "Live" : ""),
          title: espn.name,
          venue: espn.venue || undefined,
          broadcasts: espn.broadcasts.length > 0 ? espn.broadcasts : undefined,
          competitors:
            espn.away && espn.home
              ? [
                  buildCompetitor(espn.away, espn.leagueId, false, espn.awayScore, espn.awayWinner),
                  buildCompetitor(espn.home, espn.leagueId, true, espn.homeScore, espn.homeWinner),
                ]
              : [],
          matchTerms: uniqueTerms(title, espn.name, feed.cleanTitle),
        }
      : {
          leagueId: effectiveSport,
          leagueName: SPORT_LABELS[effectiveSport] || targetGroup || "Live",
          leagueAbbr: leagueAbbrFor(effectiveSport, SPORT_LABELS[effectiveSport] || targetGroup || "Live"),
          state: chIsLive ? "in" : "pre",
          detail: chIsLive ? "Live" : "",
          title,
          competitors: [],
          matchTerms: uniqueTerms(title, feed.cleanTitle, feed.rawTitle),
        };

    const ch: EventChannel = {
      id,
      guideId,
      name: title,
      number: String(startNo + ordered.length),
      group: targetGroup,
      logo,
      streams: [candidate],
      programmes,
      espnMatched: Boolean(espn),
      isLive: chIsLive,
      statusDetail: chStatusDetail,
      startMs: chStartMs,
      hasParsedStart: Boolean(espn || feed.parsedStartMs !== null),
      liveMeta,
      sourcesSeen: new Set([srcIdx]),
      dedupeBasis,
    };
    if (slots) {
      slots.push(ch);
    } else {
      byBaseId.set(baseId, [ch]);
    }
    ordered.push(ch);
  }

  if (seenUnmatchedDirty) {
    const entries = Object.entries(seenUnmatched);
    if (entries.length > UNMATCHED_MAX_ENTRIES) {
      entries.sort((a, b) => b[1].lastSeen - a[1].lastSeen);
      const trimmed: Record<string, SeenUnmatchedEntry> = {};
      for (const [k, v] of entries.slice(0, UNMATCHED_MAX_ENTRIES)) trimmed[k] = v;
      writeKvJson("seen_unmatched_v1", trimmed, nowMs);
    } else {
      writeKvJson("seen_unmatched_v1", seenUnmatched, nowMs);
    }
  }

  const healthyOrdered: EventChannel[] = [];
  for (let idx = 0; idx < ordered.length; idx++) {
    const ch = ordered[idx];
    ch.streams.sort((a, b) => {
      const pa = a.sourcePriority ?? 999;
      const pb = b.sourcePriority ?? 999;
      if (pa !== pb) return pa - pb;
      const resDiff = scoreStreamResolution(b.rawTitle || b.name) - scoreStreamResolution(a.rawTitle || a.name);
      if (resDiff !== 0) return resDiff;
      const ia = a.sourceIndex ?? 0;
      const ib = b.sourceIndex ?? 0;
      if (ia !== ib) return ia - ib;
      return a.url.localeCompare(b.url);
    });

    const dedupedStreams: StreamCandidate[] = [];
    const seenStreamUrls = new Set<string>();
    for (const s of ch.streams) {
      const cleanUrl = s.url.trim();
      if (!cleanUrl || seenStreamUrls.has(cleanUrl)) continue;
      seenStreamUrls.add(cleanUrl);
      const bestGroup = s.targetGroup;
      dedupedStreams.push({
        name: (s.name || "Stream").slice(0, 180),
        rawTitle: s.rawTitle,
        url: cleanUrl,
        sourceName: s.sourceName,
        sourcePriority: s.sourcePriority,
        sourceIndex: s.sourceIndex,
      });
      if (dedupedStreams.length === 1 && bestGroup) {
        ch.group = bestGroup;
      }
      if (dedupedStreams.length >= 16) break;
    }
    ch.streams = dedupedStreams;

    ch.number = String(startNo + healthyOrdered.length);
    delete ch.sourcesSeen;
    delete ch.dedupeBasis;
    healthyOrdered.push(ch);
  }
  ordered.length = 0;
  for (let i = 0; i < healthyOrdered.length; i++) ordered.push(healthyOrdered[i]);

  const result: LineupResult = {
    channels: ordered,
    espnMatchedCount,
    rawFeedCount: rawCount,
    sourceGroups,
  };
  return result;
  }
}

function cleanPath(rawPath: string): string {
  const q = rawPath.indexOf("?");
  return q >= 0 ? rawPath.slice(0, q) : rawPath;
}

const sportsHandle = createSportsHandler();

function isSportsFeedRoute(path: string): boolean {
  return (
    path === "/ether/v1/live/sports/events" ||
    path.startsWith("/ether/v1/live/sports/events/") ||
    path === "/ether/v1/live/sports/entities" ||
    path === "/ether/v1/live/sports/standings" ||
    path === "/ether/v1/screens/sports/sources/game-links"
  );
}

export function handle(req: Request) {
  const path = cleanPath(req.path || "/");

  if (path === "/ether/health") {
    const sportsCfg = parseSportsSettings(req.settings);
    return {
      status: 200,
      body: {
        status: "ok",
        reason: "",
        provider: "espn",
        feed: "sports",
        leagues: sportsCfg.leagues.map((l) => l.id),
        region: sportsCfg.region,
      },
    };
  }

  if (isSportsFeedRoute(path)) {
    if (path === "/ether/v1/live/sports/events" && !getBoolSetting(req, "publishLiveEvents", true)) {
      return { status: 200, body: { events: [], nextPollSec: 60 } };
    }
    return sportsHandle(req as any);
  }

  if (path === "/ether/configure") {
    const errors: Record<string, string> = {};
    const incoming = parseConfigureSettings(req);
    const sourceStrategy = readIncomingStr(incoming, req, "sourceStrategy", "combine");
    if (sourceStrategy !== "combine" && sourceStrategy !== "failover") {
      errors.sourceStrategy = "Select combine or failover.";
    }
    const m3uUrl = readIncomingStr(incoming, req, "m3uUrl");
    if (m3uUrl && !isValidHttpUrl(m3uUrl)) {
      errors.m3uUrl = "Enter a valid HTTP or HTTPS URL.";
    }
    if ("m3uPriority" in incoming) {
      const rawPrio = incoming.m3uPriority;
      const n = typeof rawPrio === "number" ? rawPrio : parseFloat(String(rawPrio ?? "").trim());
      if (!Number.isFinite(n) || n < 1) {
        errors.m3uPriority = "Enter a priority of 1 or higher.";
      }
    }
    if ("m3uUrls" in incoming) {
      const val = incoming.m3uUrls;
      const list = parseRawListValue(val);
      if (list.some((u) => !isValidHttpUrl(u))) {
        errors.m3uUrls = "All M3U URLs must be valid HTTP or HTTPS URLs.";
      }
    }
    const xtServer = normalizeBaseUrl(readIncomingStr(incoming, req, "xtreamServer"));
    if (xtServer && !isValidHttpUrl(xtServer)) {
      errors.xtreamServer = "Enter a valid HTTP or HTTPS server URL.";
    }
    const xtOut = readIncomingStr(incoming, req, "xtreamOutput", "m3u8");
    if (xtOut !== "ts" && xtOut !== "m3u8") {
      errors.xtreamOutput = "Select ts or m3u8.";
    }
    if ("xtreamPriority" in incoming) {
      const rawPrio = incoming.xtreamPriority;
      const n = typeof rawPrio === "number" ? rawPrio : parseFloat(String(rawPrio ?? "").trim());
      if (!Number.isFinite(n) || n < 1) {
        errors.xtreamPriority = "Enter a priority of 1 or higher.";
      }
    }
    const bkpServer = normalizeBaseUrl(readIncomingStr(incoming, req, "backupXtreamServer"));
    if (bkpServer && !isValidHttpUrl(bkpServer)) {
      errors.backupXtreamServer = "Enter a valid HTTP or HTTPS server URL.";
    }
    const bkpOut = readIncomingStr(incoming, req, "backupXtreamOutput", "m3u8");
    if (bkpOut !== "ts" && bkpOut !== "m3u8") {
      errors.backupXtreamOutput = "Select ts or m3u8.";
    }
    if ("backupXtreamPriority" in incoming) {
      const rawPrio = incoming.backupXtreamPriority;
      const n = typeof rawPrio === "number" ? rawPrio : parseFloat(String(rawPrio ?? "").trim());
      if (!Number.isFinite(n) || n < 1) {
        errors.backupXtreamPriority = "Enter a priority of 1 or higher.";
      }
    }
    if ("backupXtreamServers" in incoming) {
      const entries = parseRawListValue(incoming.backupXtreamServers);
      for (const e of entries) {
        const okPipe = /^https?:\/\/[^|\s]+\|[^|]+\|[^|]+(\|(ts|m3u8))?$/i.test(e);
        const okAuth = /^https?:\/\/[^:@\s]+:[^@\s]+@[a-z0-9.-]+(?::\d{1,5})?(?:[/?#]|$)/i.test(e);
        if (!okPipe && !okAuth) {
          errors.backupXtreamServers = "Use https://server|username|password (optional |ts or |m3u8) or https://user:pass@server.";
          break;
        }
      }
    }
    const startChannel = readIncomingStr(incoming, req, "startChannel", "1001");
    if (!/^\d+$/.test(startChannel) || parseInt(startChannel, 10) < 1) {
      errors.startChannel = "Enter a positive channel number.";
    }
    const groupMode = readIncomingStr(incoming, req, "groupMode", "source");
    if (groupMode !== "source" && groupMode !== "by_sport" && groupMode !== "single") {
      errors.groupMode = "Select source, by_sport, or single.";
    }
    const filterMode = readIncomingStr(incoming, req, "filterMode", "active_events");
    if (filterMode !== "active_events" && filterMode !== "espn_and_timestamped" && filterMode !== "espn_only") {
      errors.filterMode = "Select a supported event filter.";
    }
    const marketScope = readIncomingStr(incoming, req, "marketScope", "all");
    if (marketScope !== "all" && marketScope !== "top6" && marketScope !== "na_uk") {
      errors.marketScope = "Select all, top6, or na_uk.";
    }
    const eventDedupeMode = readIncomingStr(incoming, req, "eventDedupeMode", "merge_all");
    if (eventDedupeMode !== "merge_all" && eventDedupeMode !== "cross_source") {
      errors.eventDedupeMode = "Select merge_all or cross_source.";
    }
    if ("eventLeadHours" in incoming) {
      const rawLead = incoming.eventLeadHours;
      const n = typeof rawLead === "number" ? rawLead : parseFloat(String(rawLead ?? "").trim());
      if (!Number.isFinite(n) || n < 0 || n > 72) {
        errors.eventLeadHours = "Enter hours between 0 and 72.";
      }
    }
    if ("eventAfterHours" in incoming) {
      const rawAfter = incoming.eventAfterHours;
      const n = typeof rawAfter === "number" ? rawAfter : parseFloat(String(rawAfter ?? "").trim());
      if (!Number.isFinite(n) || n < 0 || n > 24) {
        errors.eventAfterHours = "Enter hours between 0 and 24.";
      }
    }
    if ("selectedGroups" in incoming) {
      const val = incoming.selectedGroups;
      if (val !== undefined && val !== null && typeof val !== "string" && (!Array.isArray(val) || val.some((x) => typeof x !== "string"))) {
        errors.selectedGroups = "Select one or more groups.";
      }
    }
    for (const boolKey of ["autoSelectLiveGroups", "autoIncludeNewGroups", "hideAdultGroups", "televisedOnly", "publishLiveEvents"]) {
      if (boolKey in incoming) {
        const val = incoming[boolKey];
        if (val !== undefined && val !== null && typeof val !== "boolean") {
          errors[boolKey] = "Must be true or false.";
        }
      }
    }
    if (
      "leagues" in incoming ||
      "region" in incoming ||
      "broadcastDisplay" in incoming ||
      "standingsDefaultLeague" in incoming
    ) {
      const sportsCheck = validateSportsConfigure({
        ...(incoming.leagues !== undefined ? { leagues: incoming.leagues } : {}),
        ...(incoming.region !== undefined ? { region: incoming.region } : {}),
        ...(incoming.broadcastDisplay !== undefined ? { broadcastDisplay: incoming.broadcastDisplay } : {}),
        ...(incoming.standingsDefaultLeague !== undefined
          ? { standingsDefaultLeague: incoming.standingsDefaultLeague }
          : {}),
      });
      if (sportsCheck.errors) {
        if (sportsCheck.errors["/leagues"]) errors.leagues = sportsCheck.errors["/leagues"];
        if (sportsCheck.errors["/region"]) errors.region = sportsCheck.errors["/region"];
        if (sportsCheck.errors["/broadcastDisplay"]) errors.broadcastDisplay = sportsCheck.errors["/broadcastDisplay"];
        if (sportsCheck.errors["/standingsDefaultLeague"]) {
          errors.standingsDefaultLeague = sportsCheck.errors["/standingsDefaultLeague"];
        }
      }
    }
    return { status: 200, body: { errors } };
  }

  if (path === "/ether/test") {
    const cfg = resolveSourceConfig(req);
    if (!cfg.hasAnySource) {
      if (cfg.partialXtreamLabels.length > 0) {
        return {
          status: 200,
          body: {
            ok: false,
            message: `Incomplete Xtream settings for: ${cfg.partialXtreamLabels.join(", ")}. Enter server, username, and password and click Save before testing.`,
          },
        };
      }
      const sportsProbe = sportsHandle({ method: "POST", path: "/ether/test", settings: req.settings });
      if (sportsProbe.status < 400 && (sportsProbe.body as { ok?: boolean } | null)?.ok) {
        const sportsMsg = String((sportsProbe.body as { message?: string }).message || "ESPN Sports ready");
        return {
          status: 200,
          body: {
            ok: true,
            message: `Sports feed OK (${sportsMsg}). No IPTV source granted or configured yet for Live TV event channels.`,
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: false,
          message: "No IPTV source granted in plugin permissions and no M3U URL or Xtream Codes login saved in plugin settings.",
        },
      };
    }

    try {
      const nowMs = Date.now();
      const sourceStatuses: string[] = [];
      let xtreamOk = false;
      const discovered: string[] = [];

      for (const src of cfg.sources) {
        if (src.kind === "ether") {
          const groupNames = src.groups.map((g) => g.name).filter(Boolean);
          sourceStatuses.push(`${src.label}: Ether ${src.providerKind.toUpperCase()} (${groupNames.length} groups)`);
          discovered.push(...groupNames);
          if (groupNames.length > 0) xtreamOk = true;
        } else if (src.kind === "xtream") {
          const acct = checkXtreamAccount(src.server, src.username, src.password);
          if (acct.ok) xtreamOk = true;
          sourceStatuses.push(`${src.label}: ${acct.message}`);
          try {
            discovered.push(...fetchXtreamCategoriesOnly(src.server, src.username, src.password, 3500));
          } catch {
            // Continue checking remaining sources.
          }
        } else {
          sourceStatuses.push(`${src.label}: M3U configured`);
          try {
            discovered.push(...parseM3uFeeds(src.url, nowMs, [], cfg.hideAdultGroups, 4000).sourceGroups);
          } catch {
            // Continue checking remaining sources.
          }
        }
      }

      if (discovered.length > 0) {
        updateKnownAndAutoGroups(cfg.sourcesSig, discovered, false, cfg.hideAdultGroups);
      }
      const fallbackDiscovered =
        discovered.length > 0
          ? discovered
          : readKvJsonStale<string[]>(`discovered_groups_v1_${cfg.sourcesSig}`, 7 * 24 * 3600 * 1000, nowMs) || [];
      const allGroups = sortDiscoveredGroups(fallbackDiscovered, cfg.selectedGroups);

      if (cfg.selectedGroups.length === 0) {
        return {
          status: 200,
          body: {
            ok: allGroups.length > 0 || xtreamOk,
            message: `${sourceStatuses.join(" | ")}. Discovered ${allGroups.length} source groups. Tick the groups you want in Included groups below and click Save.`,
          },
        };
      }

      const matchedGroupCount = allGroups.filter(
        (g) => !(cfg.hideAdultGroups && isAdultGroup(g)) && matchesGroupPattern(g, cfg.selectedGroups),
      ).length;
      if (allGroups.length > 0 && matchedGroupCount === 0) {
        const sample = allGroups.slice(0, 8).join(", ");
        return {
          status: 200,
          body: {
            ok: false,
            message: `${sourceStatuses.join(" | ")}. None of your ${cfg.selectedGroups.length} selected groups matched the provider's ${allGroups.length} groups${sample ? ` (sample: ${sample})` : ""}.`,
          },
        };
      }

      const cacheKey = computeLineupCacheKey(req, cfg);
      const cached =
        memLineup && memLineup.key === cacheKey
          ? memLineup.value
          : readKvJsonStale<LineupResult>(cacheKey, 24 * 3600 * 1000, nowMs);
      const lineupSummary = cached
        ? ` Serving ${cached.channels.length} active live/PPV event channels (${cached.espnMatchedCount} matched with ESPN/Tickarr).`
        : " Ready — event channels will load on next refresh.";

      const matchVerb = cfg.usingAutoSelectedGroups
        ? `Auto-selected ${matchedGroupCount} live/PPV groups`
        : `Matched ${matchedGroupCount} selected groups`;

      return {
        status: 200,
        body: {
          ok: matchedGroupCount > 0 || xtreamOk || cfg.m3uSources.length > 0,
          message: `${sourceStatuses.join(" | ")}. ${matchVerb} across ${allGroups.length} provider groups.${lineupSummary}`,
        },
      };
    } catch (e) {
      return { status: 200, body: { ok: false, message: sanitizeErrorText(e) } };
    }
  }

  if (path === "/ether/event") {
    return { status: 200, body: { ack: [] } };
  }

  if (path === "/ether/channels.json") {
    try {
      const lineup = getLineup(req, false);
      const channels = lineup.channels.map((c) => {
        const capped = c.streams.slice(0, 16);
        return {
          id: c.id,
          name: c.name,
          number: c.number,
          group: c.group,
          logo: c.logo,
          guideId: c.guideId,
          ...(capped[0]?.url.startsWith("livetv-ref://")
            ? { streamRef: capped[0].url }
            : { streamUrl: capped[0]?.url || "" }),
          streams: capped.map((s, idx) =>
            s.url.startsWith("livetv-ref://")
              ? {
                  name: (s.name || `Stream ${idx + 1}`).slice(0, 180),
                  streamRef: s.url,
                  priority: idx,
                }
              : {
                  name: (s.name || `Stream ${idx + 1}`).slice(0, 180),
                  url: s.url,
                  priority: idx,
                },
          ),
          programmes: c.programmes,
        };
      });
      return { status: 200, body: { channels } };
    } catch {
      return { status: 503, body: { error: { code: "refresh_failed", message: "Lineup temporarily unavailable." } } };
    }
  }

  if (path.startsWith("/ether/guide/") && path.endsWith(".json")) {
    const id = decodeURIComponent(path.slice("/ether/guide/".length, -5));
    try {
      const lineup = getLineup(req, false);
      const ch = lineup.channels.find((c) => c.id === id || c.guideId === id);
      let programs = ch ? ch.programmes : [];
      const query = req.query as Record<string, unknown> | undefined;
      const fromRaw = query ? (Array.isArray(query.from) ? query.from[0] : query.from) : undefined;
      const toRaw = query ? (Array.isArray(query.to) ? query.to[0] : query.to) : undefined;
      const fromMs = fromRaw ? Date.parse(String(fromRaw)) : NaN;
      const toMs = toRaw ? Date.parse(String(toRaw)) : NaN;
      if (Number.isFinite(fromMs) || Number.isFinite(toMs)) {
        programs = programs.filter((p) => {
          const pStart = Date.parse(p.start);
          const pStop = Date.parse(p.stop);
          if (Number.isFinite(fromMs) && Number.isFinite(pStop) && pStop < fromMs) return false;
          if (Number.isFinite(toMs) && Number.isFinite(pStart) && pStart > toMs) return false;
          return true;
        });
      }
      return { status: 200, body: { programs } };
    } catch {
      return { status: 200, body: { programs: [] } };
    }
  }

  if (path.startsWith("/stream/tv/") && path.endsWith(".json")) {
    const id = decodeURIComponent(path.slice("/stream/tv/".length, -5));
    try {
      const lineup = getLineup(req, false);
      const ch = lineup.channels.find((c) => c.id === id);
      return { status: 200, body: { streams: ch ? ch.streams.map((s) => ({ name: s.name, url: s.url })) : [] } };
    } catch {
      return { status: 200, body: { streams: [] } };
    }
  }

  if (path === "/ether/options/selectedGroups" || path.startsWith("/ether/options/")) {
    if (path !== "/ether/options/selectedGroups") {
      return { status: 200, body: [] };
    }
    const cfg = resolveSourceConfig(req);
    if (!cfg.hasAnySource) {
      return { status: 200, body: [] };
    }
    const rawQ = (req.query as Record<string, unknown> | undefined)?.q;
    const q = String(Array.isArray(rawQ) ? rawQ[0] ?? "" : rawQ ?? "").trim().toLowerCase();
    const excludedGroupNames = new Set<string>();
    const enabledGroupNames = new Set<string>();
    const adultGroupNames = new Set<string>();
    const nonAdultGroupNames = new Set<string>();
    for (const src of cfg.sources) {
      if (src.kind !== "ether") continue;
      for (const g of src.groups) {
        if (!g.name) continue;
        const low = g.name.toLowerCase();
        if (g.excluded) excludedGroupNames.add(low);
        else enabledGroupNames.add(low);
        if (g.adult) adultGroupNames.add(low);
        else nonAdultGroupNames.add(low);
      }
    }
    const extCached = readKvJsonStale<string[]>(`external_groups_v1_${cfg.sourcesSig}`, 7 * 24 * 3600 * 1000, Date.now());
    const externalGroupNames = new Set<string>(
      Array.isArray(extCached) ? extCached.map((g) => String(g).toLowerCase()) : [],
    );
    const groups = discoverGroupsForSources(cfg, Date.now(), true).filter((g) => {
      const low = g.toLowerCase();
      const isEtherAdultOnly = adultGroupNames.has(low) && !nonAdultGroupNames.has(low) && !externalGroupNames.has(low);
      if (cfg.hideAdultGroups && (isAdultGroup(g) || isEtherAdultOnly)) return false;
      if (q && !low.includes(q)) return false;
      return true;
    });
    const sorted = sortDiscoveredGroups(groups, cfg.selectedGroups);
    return {
      status: 200,
      body: sorted.map((g) => {
        const low = g.toLowerCase();
        const isExcludedOnly = excludedGroupNames.has(low) && !enabledGroupNames.has(low) && !externalGroupNames.has(low);
        return {
          value: g,
          label: isExcludedOnly ? `${g} (excluded in Live TV)` : g,
        };
      }),
    };
  }

  const queryValues = (q: Record<string, unknown> | undefined, key: string): string[] => {
    const raw = q?.[key];
    if (Array.isArray(raw)) {
      return raw.flatMap((v) => String(v ?? "").split(",")).map((s) => s.trim()).filter(Boolean);
    }
    if (raw === undefined || raw === null) return [];
    return String(raw).split(",").map((s) => s.trim()).filter(Boolean);
  };

  const normalizeMatchupTeam = (raw: string): string => {
    const stripped = raw
      .replace(/\([^)]*\)/g, " ")
      .replace(/^#\d+\s+/, "")
      .replace(/\b(?:fc|cf|sc|ac|as|afc|de|club)\b/gi, " ");
    return normalizeForMatch(stripped).trim();
  };

  type EmittedActiveEntry = {
    league: { id: string; name: string; abbr: string };
    title: string;
    start: string;
    seenAt: number;
    goneAt?: number;
  };

  const buildLiveEventsList = () => {
    if (!getBoolSetting(req, "publishLiveEvents", true)) {
      return [];
    }
    const cfg = resolveSourceConfig(req);
    if (!cfg.hasAnySource) {
      return [];
    }
    const nowMs = Date.now();
    const tickarrEnabled = getSetting(req, "tickarrMode", "on") === "on";
    const marketScope = normalizeMarketScope(getSetting(req, "marketScope", "all"));
    const televisedOnly = getBoolSetting(req, "televisedOnly", true);

    const matchedLineupGameIds = new Set<string>();
    if (televisedOnly) {
      const cacheKey = computeLineupCacheKey(req, cfg);
      const cachedLineup =
        memLineup && memLineup.key === cacheKey
          ? memLineup.value
          : readKvJsonStale<LineupResult>(cacheKey, 24 * 3600 * 1000, nowMs);
      if (cachedLineup?.channels) {
        for (const ch of cachedLineup.channels) {
          if (ch.liveMeta?.espnGameId) matchedLineupGameIds.add(ch.liveMeta.espnGameId);
        }
      }
    }

    const { espnBase, tickarrGames } = loadSchedules(nowMs, tickarrEnabled, false);
    if (espnBase.length === 0 && tickarrGames.length === 0) {
      return [];
    }

    const seenApiIds = new Set<string>();
    const seenMatchups = new Set<string>();
    const seenEventIds = new Set<string>();
    const items: { hasLiveScore: boolean; event: StoredLiveEvent["event"] }[] = [];

    for (const g of espnBase.concat(tickarrGames)) {
      if (!isGameInMarketScope(g, marketScope)) continue;
      if (g.state !== "post" && televisedOnly && g.broadcasts.length === 0 && !matchedLineupGameIds.has(g.id)) {
        continue;
      }
      if (seenApiIds.has(g.id)) continue;
      if (g.state !== "post" && g.away && g.home) {
        const keys: string[] = [];
        const aShort = normalizeMatchupTeam(g.away.shortDisplayName || g.away.displayName);
        const hShort = normalizeMatchupTeam(g.home.shortDisplayName || g.home.displayName);
        if (aShort && hShort) keys.push(`${g.sport}|${[aShort, hShort].sort().join("|")}`);
        const aFull = normalizeMatchupTeam(g.away.displayName || "");
        const hFull = normalizeMatchupTeam(g.home.displayName || "");
        if (aFull && hFull) keys.push(`${g.sport}|${[aFull, hFull].sort().join("|")}`);
        if (keys.some((k) => seenMatchups.has(k))) continue;
        for (const k of keys) seenMatchups.add(k);
      }
      seenApiIds.add(g.id);
      const ev = espnGameToLiveEvent(g, nowMs);
      if (seenEventIds.has(ev.id)) continue;
      seenEventIds.add(ev.id);
      const hasLiveScore =
        ev.competitors.some((c) => Boolean(c.score)) ||
        Boolean(ev.status.detail && ev.status.detail !== "Live");
      items.push({ hasLiveScore, event: ev });
    }

    const activeKvKey = `emitted_active_v2_${fnv1aHex(`${cfg.sourcesSig}|${marketScope}|${televisedOnly ? 1 : 0}`)}`;
    const rawActive = readKvJsonStale<Record<string, EmittedActiveEntry>>(activeKvKey, 24 * 3600 * 1000, nowMs);
    const activeMap: Record<string, EmittedActiveEntry> =
      rawActive && typeof rawActive === "object" ? { ...rawActive } : {};
    let kvChanged = false;

    for (const { event: ev } of items) {
      if (ev.status.state === "in" || ev.status.state === "delayed") {
        const prev = activeMap[ev.id];
        if (!prev || prev.goneAt !== undefined || nowMs - prev.seenAt >= 300_000) {
          activeMap[ev.id] = {
            league: ev.league,
            title: ev.title,
            start: ev.start,
            seenAt: nowMs,
          };
          kvChanged = true;
        }
      } else if (ev.status.state === "post") {
        const prev = activeMap[ev.id];
        if (prev && prev.goneAt === undefined) {
          prev.goneAt = nowMs;
          kvChanged = true;
        }
      }
    }

    for (const [prevId, entry] of Object.entries(activeMap)) {
      if (!entry || typeof entry.seenAt !== "number" || nowMs - entry.seenAt > 24 * 3600 * 1000) {
        delete activeMap[prevId];
        kvChanged = true;
        continue;
      }
      if (entry.goneAt !== undefined && nowMs - entry.goneAt > 2 * 3600 * 1000) {
        delete activeMap[prevId];
        kvChanged = true;
        continue;
      }
      if (!seenEventIds.has(prevId)) {
        if (entry.goneAt === undefined) {
          entry.goneAt = nowMs;
          kvChanged = true;
        }
        seenEventIds.add(prevId);
        items.push({
          hasLiveScore: false,
          event: {
            id: prevId,
            feed: "events",
            category: "sports",
            league: entry.league,
            title: entry.title,
            start: entry.start,
            status: { state: "post", detail: "Final" },
            competitors: [],
            updatedAt: new Date(nowMs).toISOString(),
          },
        });
      }
    }

    if (kvChanged) {
      writeKvJson(activeKvKey, activeMap, nowMs);
    }

    const activeItems = items.filter((x) => x.event.status.state !== "post");
    const postItems = items.filter((x) => x.event.status.state === "post");
    const stateRank = (s: string) => (s === "in" ? 0 : s === "delayed" ? 1 : 2);
    activeItems.sort((a, b) => {
      const ra = stateRank(a.event.status.state);
      const rb = stateRank(b.event.status.state);
      if (ra !== rb) return ra - rb;
      if (ra <= 1 && a.hasLiveScore !== b.hasLiveScore) return a.hasLiveScore ? -1 : 1;
      return Date.parse(a.event.start) - Date.parse(b.event.start);
    });
    postItems.sort((a, b) => Date.parse(b.event.start) - Date.parse(a.event.start));
    return activeItems.slice(0, 320).concat(postItems.slice(0, 80)).map((x) => x.event);
  };

  if (path === "/ether/v1/live/events/events") {
    try {
      const query = req.query as Record<string, unknown> | undefined;
      let events = buildLiveEventsList();
      const idFilter = queryValues(query, "ids").map((raw) => {
        const idx = raw.lastIndexOf(":");
        return idx >= 0 ? raw.slice(idx + 1) : raw;
      });
      if (idFilter.length > 0) {
        const idSet = new Set(idFilter);
        events = events.filter((ev) => idSet.has(ev.id));
      }
      const leagueFilter = queryValues(query, "league").map((l) => l.toLowerCase());
      if (leagueFilter.length > 0) {
        const leagueSet = new Set(leagueFilter);
        events = events.filter((ev) => leagueSet.has(ev.league.id.toLowerCase()));
      }
      const fromRaw = queryValues(query, "from")[0];
      const toRaw = queryValues(query, "to")[0];
      const fromMs = fromRaw ? Date.parse(fromRaw) : NaN;
      const toMs = toRaw ? Date.parse(toRaw) : NaN;
      if (Number.isFinite(fromMs) || Number.isFinite(toMs)) {
        events = events.filter((ev) => {
          if (ev.status.state === "in" || ev.status.state === "delayed") return true;
          const s = Date.parse(ev.start);
          if (!Number.isFinite(s)) return true;
          if (Number.isFinite(fromMs) && s < fromMs - 4 * 3600 * 1000) return false;
          if (Number.isFinite(toMs) && s > toMs) return false;
          return true;
        });
      }
      return { status: 200, body: { events, nextPollSec: 60 } };
    } catch {
      return { status: 200, body: { events: [], nextPollSec: 60 } };
    }
  }

  if (path.startsWith("/ether/v1/live/events/events/")) {
    const rawId = decodeURIComponent(path.slice("/ether/v1/live/events/events/".length));
    const localId = rawId.slice(rawId.lastIndexOf(":") + 1);
    try {
      const ev = buildLiveEventsList().find((item) => item.id === localId || item.id === rawId);
      if (ev) {
        return { status: 200, body: ev };
      }
    } catch {
      // Fall through to 404 when source fetch fails.
    }
    return { status: 404, body: { error: { code: "not_found", message: "Event not found." } } };
  }

  if (path === "/ether/view/overview") {
    const cfg = resolveSourceConfig(req);
    const nowMs = Date.now();
    const cacheKey = computeLineupCacheKey(req, cfg);
    let channels: EventChannel[] = [];
    let espnMatchedCount = 0;
    let notice = !cfg.hasAnySource
      ? "$t:missing_source"
      : cfg.selectedGroups.length === 0 && !cfg.usingAutoSelectedGroups
        ? "$t:no_categories_selected"
        : "";
    try {
      const cached =
        memLineup && memLineup.key === cacheKey
          ? memLineup.value
          : readKvJsonStale<LineupResult>(cacheKey, 24 * 60 * 60 * 1000, nowMs);
      if (cached) {
        channels = cached.channels;
        espnMatchedCount = cached.espnMatchedCount;
      } else if (cfg.hasAnySource && (cfg.selectedGroups.length > 0 || cfg.usingAutoSelectedGroups)) {
        notice = "$t:overview_warming";
      }
    } catch {
      notice = "$t:unreachable";
    }

    const timing = readKvJson<RefreshTrace>("timing_" + cacheKey, 86400000, nowMs);
    const liveList = channels.filter((c) => {
      if (typeof c.isLive === "boolean") return c.isLive;
      const s = c.startMs ?? nowMs;
      return s <= nowMs && s + 4 * 3600 * 1000 >= nowMs;
    });
    const upcomingList = channels.filter((c) => !liveList.includes(c));
    const leadHours = getClampedNumberSetting(req, "eventLeadHours", 6, 0, 72);
    const liveStreamsTotal = liveList.reduce((acc, c) => acc + c.streams.length, 0);
    const liveFailoverCount = liveList.filter((c) => c.streams.length > 1).length;
    const totalCount = channels.length;
    const matchedPct = totalCount > 0 ? Math.round((espnMatchedCount / totalCount) * 100) : 0;

    const rawTab = queryValues(req.query as Record<string, unknown> | undefined, "tab")[0] || "live";
    const activeTab = rawTab === "upcoming" || rawTab === "sources" ? rawTab : "live";

    const timingErrors = timing?.errors || [];
    const sourceHasError = (label: string) =>
      timingErrors.some((err) => err.toLowerCase().includes(label.toLowerCase()));

    const sportsCfg = parseSportsSettings(req.settings);
    const healthItems = [
      {
        label: "Sports feed",
        value: `${sportsCfg.leagues.length} leagues · ${sportsCfg.region.toUpperCase()}`,
        level: "ok",
      },
      ...cfg.sources.map((s) => ({
        label: s.label,
        value: `${s.kind.toUpperCase()} · P${s.priority}`,
        level: sourceHasError(s.label) ? "warn" : "ok",
      })),
      {
        label: "Last refresh",
        value: timing ? `${timing.stage} · ${(timing.elapsed / 1000).toFixed(1)}s` : "Pending",
        level: timing ? (timingErrors.length > 0 ? "warn" : "ok") : "unknown",
      },
    ];

    const toTableRow = (c: EventChannel, isLiveRow: boolean) => {
      const topQuality = c.streams[0] ? formatQualityBadge(c.streams[0].rawTitle || c.streams[0].name) : "";
      const isDelayed = isLiveRow && c.liveMeta?.state === "delayed";
      const broadcastLabel = (c.liveMeta?.broadcasts || []).slice(0, 2).join(" / ");
      const baseNowPlaying = c.statusDetail || (isLiveRow ? "Live" : "Scheduled");
      const showBroadcastInStatus =
        sportsCfg.broadcastDisplay === "status" ||
        (sportsCfg.broadcastDisplay === "live_only" && isLiveRow);
      const nowPlaying =
        showBroadcastInStatus &&
        broadcastLabel &&
        !baseNowPlaying.toLowerCase().includes(broadcastLabel.toLowerCase())
          ? `${baseNowPlaying} · ${broadcastLabel}`
          : baseNowPlaying;
      const streamRows = c.streams.slice(0, 16).map((s, idx) => {
        const sQuality = formatQualityBadge(s.rawTitle || s.name);
        const srcLabel =
          s.sourceIndex !== undefined && cfg.sources[s.sourceIndex]?.label
            ? cfg.sources[s.sourceIndex].label
            : "Source";
        const host = s.url.startsWith("livetv-ref://")
          ? s.sourceName || undefined
          : extractStreamHostname(s.url);
        return {
          id: `${c.id}_s_${idx}`,
          priority: idx === 0 ? "Primary" : `Backup #${idx + 1}`,
          priorityVariant: idx === 0 ? "success" : "secondary",
          source: srcLabel,
          stream: s.rawTitle || s.name,
          quality: sQuality || "HD",
          qualityVariant: /4k|uhd/i.test(sQuality) ? "default" : sQuality ? "secondary" : "outline",
          ...(host ? { endpoint: host } : {}),
        };
      });
      return {
        id: c.id,
        number: c.number,
        name: c.name,
        group: c.group,
        logo: c.logo || "",
        nowPlaying,
        level: isLiveRow ? (isDelayed ? "warn" : "ok") : "off",
        statusLabel: isLiveRow
          ? isDelayed
            ? c.statusDetail || "Delayed"
            : c.statusDetail || "Live"
          : c.statusDetail || "Upcoming",
        statusVariant: isLiveRow ? (isDelayed ? "warning" : "success") : "secondary",
        quality: topQuality || "HD",
        qualityVariant: /4k|uhd/i.test(topQuality) ? "default" : topQuality ? "secondary" : "outline",
        streamsLabel: `${c.streams.length} ${c.streams.length === 1 ? "stream" : "streams"}`,
        streamsVariant: c.streams.length > 1 ? "success" : "secondary",
        channelLabel: `#${c.number} · ${c.group}`,
        guideLabel: c.guideId,
        broadcastLabel: broadcastLabel || "—",
        streamRows,
      };
    };

    const sourceRows = cfg.sources.map((s, idx) => {
      const hasErr = sourceHasError(s.label);
      return {
        id: `src_${idx}`,
        priority: `P${s.priority}`,
        label: s.label,
        kind: s.kind.toUpperCase(),
        status: hasErr ? "Warning" : "Active",
        statusVariant: hasErr ? "warning" : "success",
      };
    });
    const warningRows = timingErrors.map((err, idx) => ({
      id: `err_${idx}`,
      line: sanitizeErrorText(err),
    }));
    const stepRows = (timing?.steps || []).map((st) => ({
      id: String(st.id),
      step: st.line,
    }));

    const eventRepeatBlock = (rowsField: string, emptyTextKey: string) => ({
      kind: "repeat",
      items: { $: rowsField },
      itemKey: { $: "id" },
      empty: { text: emptyTextKey },
      blocks: [
        {
          kind: "widget",
          widget: "ether.channelRow",
          props: {
            number: { $: "number" },
            name: { $: "name" },
            group: { $: "group" },
            logo: { $: "logo" },
            nowPlaying: { $: "nowPlaying" },
            level: { $: "level" },
          },
        },
        {
          kind: "grid",
          blocks: [
            {
              kind: "widget",
              widget: "ether.badge",
              props: { label: { $: "statusLabel" }, variant: { $: "statusVariant" } },
            },
            {
              kind: "widget",
              widget: "ether.badge",
              props: { label: { $: "quality" }, variant: { $: "qualityVariant" } },
            },
            {
              kind: "frame",
              frame: "ether.drawer",
              props: { title: { $: "name" }, openLabel: { $: "streamsLabel" } },
              blocks: [
                {
                  kind: "summary-line",
                  label: "$t:drawer_channel",
                  value: { kind: "text", field: { $: "channelLabel" } },
                },
                {
                  kind: "summary-line",
                  label: "$t:drawer_guide",
                  value: { kind: "text", field: { $: "guideLabel" } },
                },
                {
                  kind: "summary-line",
                  label: "$t:drawer_broadcast",
                  value: { kind: "text", field: { $: "broadcastLabel" } },
                },
                {
                  kind: "table",
                  variant: "app",
                  rows: { $: "streamRows" },
                  rowKey: { $: "id" },
                  columns: [
                    {
                      header: "$t:col_priority",
                      cell: { kind: "badge", field: { $: "priority" }, variant: { $: "priorityVariant" } },
                    },
                    { header: "$t:col_source", cell: { kind: "text", field: { $: "source" } } },
                    { header: "$t:col_stream", cell: { kind: "text", field: { $: "stream" } } },
                    {
                      header: "$t:col_quality",
                      cell: { kind: "badge", field: { $: "quality" }, variant: { $: "qualityVariant" } },
                    },
                    { header: "$t:col_endpoint", cell: { kind: "text", field: { $: "endpoint" }, tone: "muted" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const tabBlocks =
      activeTab === "upcoming"
        ? [eventRepeatBlock("upcomingRows", "$t:upcoming_empty")]
        : activeTab === "sources"
          ? [
              {
                kind: "panel",
                title: "$t:overview_source_health",
                blocks: [
                  ...(sourceRows.length > 0
                    ? [
                        {
                          kind: "table",
                          variant: "app",
                          rows: { $: "sourceRows" },
                          rowKey: { $: "id" },
                          columns: [
                            { header: "$t:col_priority", cell: { kind: "text", field: { $: "priority" }, numeric: true } },
                            { header: "$t:col_source", cell: { kind: "text", field: { $: "label" } } },
                            { header: "$t:col_type", cell: { kind: "badge", field: { $: "kind" }, variant: "secondary" } },
                            { header: "$t:col_status", cell: { kind: "badge", field: { $: "status" }, variant: { $: "statusVariant" } } },
                          ],
                        },
                      ]
                    : [{ kind: "text", content: "$t:missing_source" }]),
                  ...(warningRows.length > 0
                    ? [
                        {
                          kind: "repeat",
                          items: { $: "warningRows" },
                          itemKey: { $: "id" },
                          blocks: [{ kind: "text", content: { $: "line" }, tone: "warning" }],
                        },
                      ]
                    : []),
                ],
              },
              {
                kind: "panel",
                title: "$t:refresh_timings",
                blocks: [
                  {
                    kind: "summary-line",
                    label: "$t:last_run",
                    value: { kind: "text", field: { $: "refreshSummary" } },
                  },
                  ...(stepRows.length > 0
                    ? [
                        {
                          kind: "table",
                          variant: "app",
                          rows: { $: "stepRows" },
                          rowKey: { $: "id" },
                          columns: [{ header: "$t:col_pipeline_step", cell: { kind: "text", field: { $: "step" } } }],
                        },
                      ]
                    : []),
                ],
              },
            ]
          : [eventRepeatBlock("liveRows", "$t:live_now_empty")];

    return {
      status: 200,
      body: {
        title: "$t:overview_label",
        spec: {
          specVersion: 1,
          layout: "detail",
          header: [{ kind: "page-header", title: "$t:overview_label", description: "$t:summary" }],
          body: [
            ...(notice ? [{ kind: "text", content: notice, tone: "warning" }] : []),
            {
              kind: "grid",
              blocks: [
                {
                  kind: "stat-tile",
                  iconKey: "tv",
                  accent: "primary",
                  tone: "positive",
                  label: "$t:live_now",
                  value: { $: "liveCount" },
                  sub: { $: "liveSub" },
                },
                {
                  kind: "stat-tile",
                  iconKey: "clock",
                  accent: "secondary",
                  label: "$t:upcoming_events",
                  value: { $: "upcomingCount" },
                  sub: { $: "upcomingSub" },
                },
                {
                  kind: "stat-tile",
                  iconKey: "star",
                  accent: "secondary",
                  label: "$t:matched_espn",
                  value: { $: "espnCount" },
                  sub: { $: "espnSub" },
                },
              ],
            },
            {
              kind: "widget",
              widget: "ether.healthStrip",
              props: { items: { $: "healthItems" } },
            },
            {
              kind: "frame",
              frame: "ether.tabs",
              props: {
                param: "tab",
                tabs: [
                  { key: "live", label: { $: "liveTabLabel" } },
                  { key: "upcoming", label: { $: "upcomingTabLabel" } },
                  { key: "sources", label: "$t:overview_source_health" },
                ],
              },
              blocks: tabBlocks,
            },
          ],
        },
        data: {
          liveCount: String(liveList.length),
          liveTabLabel: `Live now (${liveList.length})`,
          liveSub: `${liveStreamsTotal} streams · ${liveFailoverCount} with failover`,
          upcomingCount: String(upcomingList.length),
          upcomingTabLabel: `Upcoming (${upcomingList.length})`,
          upcomingSub: `Within next ${leadHours}h window`,
          espnCount: String(espnMatchedCount),
          espnSub: `${matchedPct}% of ${totalCount} channels matched`,
          healthItems,
          liveRows: liveList.slice(0, 100).map((c) => toTableRow(c, true)),
          upcomingRows: upcomingList.slice(0, 100).map((c) => toTableRow(c, false)),
          sourceRows,
          warningRows,
          stepRows,
          refreshSummary: timing
            ? `${new Date(timing.started).toISOString()} · ${timing.stage} · ${(timing.elapsed / 1000).toFixed(1)}s`
            : "No refresh recorded yet.",
        },
      },
    };
  }

  return { status: 404, body: { error: { code: "not_found", message: "Route not found." } } };
}

export {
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
};

(globalThis as unknown as { handle?: typeof handle }).handle = handle;
