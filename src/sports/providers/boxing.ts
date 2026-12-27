import { TTL_IDLE_MS } from "../cache.ts";
import type { Competitor, LiveEventDetail, LiveEventStatus } from "../contract.ts";
import { buildMatchHints, extractBroadcasts, formatBroadcastSummary } from "../hints.ts";
import { formatEntityId, formatEventId, type LeagueConfig } from "../leagues.ts";
import { fetchManyBounded, type BroadcastDisplayMode, type ProviderRuntime } from "./types.ts";

const SCHEDULE_URL = "https://www.espn.com/core/boxing/story/_/id/12508267?xhr=1";
const CALENDAR_URL = "https://www.sync2cal.com/sports/fighting/boxing";
const RESULTS_URL = "https://openboxing.org/api/bouts/all/index.json";
const DAY_MS = 86_400_000;
const HISTORY_MS = 30 * DAY_MS;
const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

type Fighters = [string, string];

interface Bout {
  fighters: Fighters;
  weight?: string;
  titles?: string;
  rounds?: number;
  result?: string;
  winner?: string;
}

interface Card {
  date: string;
  venue?: string;
  broadcasters?: string[];
  bouts: [Bout, ...Bout[]];
}

interface CalendarEntry {
  fighters: Fighters;
  start: string;
  end?: string;
  venue?: string;
  canceled?: boolean;
  postponed?: boolean;
}

interface Result extends Bout {
  date: string;
  venue?: string;
}

function plainText(html: string): string {
  const entities: Record<string, string> = {
    amp: "&", apos: "'", quot: '"', nbsp: " ", lt: "<", gt: ">",
    rsquo: "’", lsquo: "‘", ndash: "–", mdash: "—",
  };
  return html.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, token: string) => {
      const number = token[1]?.toLowerCase() === "x"
        ? Number.parseInt(token.slice(2), 16) : Number(token.slice(1));
      return token.startsWith("#") && number > 0 && number <= 0x10ffff
        ? String.fromCodePoint(number) : entities[token] ?? entity;
    })
    .replace(/\s+/g, " ").trim();
}

function nameKey(name: string): string {
  return name.normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function pairKey(fighters: Fighters): string {
  return fighters.map(nameKey).sort().join("-");
}

function parseBout(line: string): Bout | undefined {
  const match = /^(?:Title fight:\s*)?(.+?)\s+vs\.?\s+([^,]+?)(?:,\s*(.*))?$/i.exec(line);
  if (!match) return undefined;
  const [, first, second, description = ""] = match;
  const details = /^(?:(\d+) rounds?|rounds? TBA)(?:,\s*)?/i.exec(description);
  const division = description.slice(details?.[0].length ?? 0).trim();
  const bout: Bout = { fighters: [first.trim(), second.trim()] };
  if (details?.[1]) bout.rounds = Number(details[1]);
  if (/^for\s/i.test(division)) {
    bout.titles = division.replace(/^for\s+/i, "");
    bout.weight = /\b((?:women's )?(?:(?:light|super|junior|mini) )?[a-z]*weights?)\s+titles?\b/i.exec(bout.titles)?.[1];
  } else if (division) {
    bout.weight = division;
  }
  return bout;
}

function parseSchedule(body: string): Card[] {
  const { content } = JSON.parse(body) as { content?: { story?: string; lastModified?: string; published?: string } };
  const anchor = new Date(content?.lastModified || content?.published || "");
  if (!content?.story || !Number.isFinite(anchor.getTime())) throw new Error("Missing ESPN boxing schedule article");
  const [, schedule] = content.story.split(/<h2\b[^>]*>\s*Full schedule:\s*<\/h2>/i, 2);
  if (schedule === undefined) throw new Error("Missing ESPN full schedule section");
  const cards: Card[] = [];
  for (const [, heading, rows] of schedule.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>([\s\S]*?)(?=<h[23]\b|$)/gi)) {
    const match = /^([a-z]+)\.?\s+(\d{1,2})(?:,\s*(\d{4}))?:\s*(.*?)(?:\s+\(([^()]*)\))?$/i.exec(plainText(heading));
    if (!match) continue;
    const [, monthName, day, year, venue, broadcaster] = match;
    const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
    if (month < 0) continue;
    // ESPN omits the year from headings, including when its winter schedule crosses January.
    let y = year ? Number(year) : anchor.getUTCFullYear();
    if (!year && month - anchor.getUTCMonth() < -6) y++;
    if (!year && month - anchor.getUTCMonth() > 6) y--;
    const date = new Date(Date.UTC(y, month, Number(day)));
    if (date.getUTCMonth() !== month) continue;
    const [main, ...undercard] = [...rows.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
      .map(([, html]) => parseBout(plainText(html).replace(/\s+-\s*$/, "")))
      .filter((bout): bout is Bout => Boolean(bout));
    if (!main) continue;
    cards.push({
      date: date.toISOString().slice(0, 10),
      venue,
      broadcasters: broadcaster?.split(/\s+and\s+|,\s*/i),
      bouts: [main, ...undercard],
    });
  }
  if (cards.length === 0) throw new Error("No boxing cards in ESPN schedule");
  return cards;
}

function parseCalendar(body: string): CalendarEntry[] {
  const entries: CalendarEntry[] = [];
  for (const [, script] of body.matchAll(/<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    const { "@graph": graph } = JSON.parse(script) as { "@graph"?: Array<{
      "@type": string;
      startDate?: string;
      endDate?: string;
      eventStatus?: string;
      homeTeam?: { name?: string };
      awayTeam?: { name?: string };
      location?: { name?: string };
    }> };
    for (const item of graph ?? []) {
      const first = item.homeTeam?.name;
      const second = item.awayTeam?.name;
      if (item["@type"] !== "SportsEvent" || !first || !second || !item.startDate) continue;
      if (!item.startDate.includes("T") || !Number.isFinite(Date.parse(item.startDate))) continue;
      entries.push({
        fighters: [first, second],
        start: item.startDate,
        end: item.endDate,
        venue: item.location?.name,
        canceled: item.eventStatus?.endsWith("/EventCancelled"),
        postponed: item.eventStatus?.endsWith("/EventPostponed"),
      });
    }
  }
  return entries;
}

interface OpenBoxer {
  name: string | { first?: string; last?: string };
}

function parseResults(body: string, now: number): Result[] {
  const rows = JSON.parse(body) as Array<{
    date: string;
    status: string;
    boxers: { boxerA: OpenBoxer; boxerB: OpenBoxer };
    result: { winner?: string; methodOfVictory?: string; totalRounds?: number };
    scheduledRounds?: number;
    weight?: { class?: string };
    titles?: Array<{ org?: { name?: { short?: string } } }>;
    location?: { venue?: string; locality?: string; country?: string };
  }>;
  const results: Result[] = [];
  for (const row of rows) {
    const age = now - Date.parse(row.date);
    if (row.status !== "FINISHED" || !Number.isFinite(age) || age > HISTORY_MS || age < -DAY_MS) continue;
    const boxerName = ({ name }: OpenBoxer) => typeof name === "string"
      ? name : [name.first, name.last].filter(Boolean).join(" ");
    const fighters: Fighters = [boxerName(row.boxers.boxerA), boxerName(row.boxers.boxerB)];
    const { winner, methodOfVictory, totalRounds } = row.result;
    const winningName = winner === "BOXER A" ? fighters[0] : winner === "BOXER B" ? fighters[1] : undefined;
    const outcome = winningName ? `${winningName} won`
      : winner === "DRAW" ? "Draw" : winner === "NO CONTEST" ? "No contest" : undefined;
    if (!outcome) continue;
    results.push({
      date: row.date,
      fighters,
      winner: winningName,
      result: [outcome, methodOfVictory, totalRounds ? `Round ${totalRounds}` : undefined].filter(Boolean).join(" · "),
      weight: row.weight?.class,
      titles: row.titles?.map((title) => title.org?.name?.short).filter(Boolean).join(", "),
      rounds: row.scheduledRounds,
      venue: [row.location?.venue, row.location?.locality, row.location?.country].filter(Boolean).join(", "),
    });
  }
  return results;
}

function cardId(card: Card): string {
  return `${card.date}-${pairKey(card.bouts[0].fighters)}`;
}

function matches(fighters: Fighters, date: string, other: Fighters, otherDate: string): boolean {
  // Local and published UTC dates can differ by one day.
  return pairKey(fighters) === pairKey(other) && Math.abs(Date.parse(date) - Date.parse(otherDate)) <= DAY_MS;
}

function toDetail(card: Card, calendar: CalendarEntry[], results: Result[], league: LeagueConfig, region: string, now: number, broadcastDisplay: BroadcastDisplayMode = "vela_only"): LiveEventDetail {
  const main = card.bouts[0];
  const timing = calendar.find((entry) => matches(main.fighters, card.date, entry.fighters, new Date(entry.start).toISOString().slice(0, 10)));
  const start = timing ? new Date(timing.start).toISOString() : `${card.date}T12:00:00.000Z`;
  const bouts = card.bouts.map((bout) => {
    const result = results.find((entry) => matches(bout.fighters, card.date, entry.fighters, entry.date));
    return result ? { ...bout, result: result.result, winner: result.winner } : bout;
  });
  const startMs = Date.parse(start);
  const parsedEndMs = timing?.end ? Date.parse(timing.end) : NaN;
  const effectiveEndMs = Number.isFinite(parsedEndMs)
    ? parsedEndMs
    : startMs + (timing ? 6 : 24) * 3_600_000;
  const mainResult = bouts[0].result;
  let status: LiveEventStatus = { state: "pre" };
  if (mainResult) status = { state: "post", detail: mainResult };
  else if (timing?.canceled) status = { state: "canceled" };
  else if (timing?.postponed) status = { state: "postponed" };
  else if (timing && now >= startMs && now < effectiveEndMs) status = { state: "in", detail: "Scheduled broadcast" };
  else if (bouts.some((bout) => bout.result) || now >= effectiveEndMs) {
    status = { state: "post", detail: "Results pending" };
  } else if (!timing) {
    // The wire requires a timestamp. Use UTC noon for sorting, and show the
    // actual date and unknown time in the upcoming screen labels.
    status.detail = `${card.date} · Time TBD`;
  }

  const competitors: Competitor[] = main.fighters.map((name) => ({
    id: formatEntityId(league.id, nameKey(name)),
    name,
    short: name.split(/\s+/).at(-1),
    winner: bouts[0].winner !== undefined && nameKey(name) === nameKey(bouts[0].winner),
  }));
  const title = main.fighters.join(" vs. ");
  const broadcasts = extractBroadcasts(undefined, [{ names: card.broadcasters }], region);
  const net = formatBroadcastSummary(broadcasts, 2);
  if (net && broadcastDisplay !== "vela_only") {
    if (status.state === "in" || status.state === "delayed") {
      const base = status.detail || (status.state === "delayed" ? "Delayed" : "Live");
      if (!base.toLowerCase().includes(net.toLowerCase())) {
        status.detail = `${base} · ${net}`;
      }
    } else if (status.state === "pre" && broadcastDisplay === "status") {
      status.detail = status.detail ? `${status.detail} · ${net}` : net;
    }
  }
  const terms = card.bouts.flatMap((bout) => [bout.fighters.join(" vs. "), ...bout.fighters]);
  return {
    id: formatEventId(league.id, cardId(card)),
    feed: "sports",
    title,
    category: "boxing",
    league: { id: league.id, name: league.name, abbr: league.abbr, logo: league.defaultLogo },
    start,
    venue: timing?.venue || card.venue,
    status,
    competitors,
    broadcasts,
    matchHints: buildMatchHints(competitors, undefined, undefined, broadcasts, terms),
    updatedAt: new Date(now).toISOString(),
    tables: [{
      title: "Fight card",
      columns: ["Bout", "Weight class", "Titles", "Rounds", "Result"],
      rows: bouts.map((bout) => [
        bout.fighters.join(" vs. "), bout.weight || "—", bout.titles || "—",
        bout.rounds ? String(bout.rounds) : "—", bout.result || "—",
      ]),
    }],
  };
}

export function getBoxingCards(league: LeagueConfig, region: string, rt: ProviderRuntime, broadcastDisplay: BroadcastDisplayMode = "vela_only"): LiveEventDetail[] {
  const now = rt.now();
  const schedule = rt.cache.read<Card[]>("boxing:schedule");
  const calendar = rt.cache.read<CalendarEntry[]>("boxing:calendar");
  const results = rt.cache.read<Result[]>("boxing:results");
  let cards = schedule?.value ?? [];
  let times = calendar?.value ?? [];
  let outcomes = results?.value ?? [];

  const sources = [
    { url: SCHEDULE_URL, current: schedule, read: (body: string) => {
      const upcoming = parseSchedule(body);
      const currentIds = new Set(upcoming.map(cardId));
      // ESPN removes finished cards from its article. Keep their undercards
      // during the results window, while dropping removed future bookings.
      const history = cards.filter((card) => {
        const age = now - Date.parse(`${card.date}T00:00:00Z`);
        return age >= DAY_MS && age <= HISTORY_MS && !currentIds.has(cardId(card));
      });
      cards = [...upcoming, ...history];
      rt.cache.write("boxing:schedule", cards, TTL_IDLE_MS);
    } },
    { url: CALENDAR_URL, current: calendar, read: (body: string) => {
      const current = parseCalendar(body);
      if (current.length === 0) throw new Error("No timed boxing cards in calendar");
      const currentPairs = new Set(current.map((entry) => pairKey(entry.fighters)));
      const history = times.filter((entry) => {
        const age = now - Date.parse(entry.start);
        return age >= DAY_MS && age <= HISTORY_MS && !currentPairs.has(pairKey(entry.fighters));
      });
      times = [...current, ...history];
      rt.cache.write("boxing:calendar", times, TTL_IDLE_MS);
    } },
    { url: RESULTS_URL, current: results, read: (body: string) => {
      outcomes = parseResults(body, now);
      rt.cache.write("boxing:results", outcomes, 15 * 60_000);
    } },
  ].filter((source) => !source.current?.fresh);

  const responses = fetchManyBounded(rt.http, sources.map(({ url }) => ({ method: "GET", url })));
  for (const [index, source] of sources.entries()) {
    const response = responses[index];
    try {
      if (!response || "error" in response || response.status !== 200) throw new Error("Upstream unavailable");
      source.read(response.body);
    } catch (err) {
      rt.log("warn", "Boxing data refresh failed", { url: source.url, error: String(err) });
    }
  }

  // A fresh install still gets recent results for known title fights. Group
  // results by card only when the schedule or a matching venue identifies it.
  const completed = new Map<string, Card>();
  for (const outcome of outcomes) {
    if (now - Date.parse(outcome.date) > HISTORY_MS) continue;
    if (cards.some((card) => card.bouts.some((bout) => matches(bout.fighters, card.date, outcome.fighters, outcome.date)))) continue;
    const key = outcome.venue ? `${outcome.date}-${nameKey(outcome.venue)}` : `${outcome.date}-${pairKey(outcome.fighters)}`;
    const card = completed.get(key);
    if (card) card.bouts.push(outcome);
    else completed.set(key, { date: outcome.date, venue: outcome.venue, bouts: [outcome] });
  }
  return [...cards, ...completed.values()].map((card) => toDetail(card, times, outcomes, league, region, now, broadcastDisplay));
}

export function checkBoxingSchedule(rt: ProviderRuntime): { ok: boolean; detail: string } {
  const [response] = fetchManyBounded(rt.http, [{ method: "GET", url: SCHEDULE_URL }]);
  try {
    if (!response || "error" in response || response.status !== 200) throw new Error("Boxing schedule unavailable");
    const count = parseSchedule(response.body).length;
    return { ok: true, detail: `ESPN boxing schedule: ${count} cards` };
  } catch (err) {
    return { ok: false, detail: String(err) };
  }
}
