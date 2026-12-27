/**
 * Self-contained Ether Live Events & Screens contract types for the merged
 * Sports & Live Events hosted plugin (community.live-events).
 */

export type LiveEventState = "pre" | "in" | "post" | "delayed" | "canceled";

export interface HostFetchRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface HostFetchResponse {
  status: number;
  headers?: Record<string, string>;
  body: string;
  truncated?: boolean;
}

export interface HostFetchError {
  code?: string;
  message: string;
}

export interface HostFetchManyOptions {
  concurrency?: number;
}

export type HostFetchManyResult = HostFetchResponse | { error: HostFetchError };

export interface LiveEventLeague {
  id: string;
  name: string;
  abbr?: string;
  logo?: string;
}

export interface LiveEventStatus {
  state: LiveEventState;
  detail?: string;
  period?: number;
  clock?: string;
  close?: boolean;
}

export interface LiveEventCompetitor {
  id: string;
  name: string;
  short?: string;
  abbr?: string;
  logo?: string;
  color?: string;
  altColor?: string;
  score?: string;
  record?: string;
  rank?: number;
  home?: boolean;
  winner?: boolean;
  entityId?: string;
}

export interface LiveEventRankRow {
  pos: number;
  name: string;
  abbr?: string;
  detail?: string;
  secondary?: string;
  entityId?: string;
}

export interface LiveEventProbability {
  label?: string;
  value: number;
  competitorId?: string;
}

export interface LiveEventBroadcast {
  name: string;
  kind?: "tv" | "stream" | "radio";
  region?: string;
}

export interface LiveEventMatchHints {
  terms?: string[];
  callsigns?: string[];
}

export interface LiveEventTable {
  title: string;
  columns: string[];
  rows: string[][];
  rowEntityIds?: string[];
}

export interface LiveEventPlay {
  clock?: string;
  period?: number;
  text: string;
  emphasis?: "score" | "key" | "normal";
  competitorId?: string;
  at?: string;
  score?: Record<string, string>;
}

export interface LiveEventProbabilityPoint {
  t: number | string;
  value: number;
}

export interface LiveEventLink {
  label: string;
  url: string;
}

export interface LiveEvent {
  id: string;
  feed: string;
  category?: string;
  league: LiveEventLeague;
  title?: string;
  start: string;
  status: LiveEventStatus;
  competitors: LiveEventCompetitor[];
  ranking?: LiveEventRankRow[];
  situation?: Record<string, string>;
  probability?: LiveEventProbability;
  venue?: string;
  broadcasts?: LiveEventBroadcast[];
  matchHints?: LiveEventMatchHints;
  updatedAt?: string;
}

export interface LiveEventDetail extends LiveEvent {
  tables?: LiveEventTable[];
  plays?: LiveEventPlay[];
  probabilitySeries?: LiveEventProbabilityPoint[];
  links?: LiveEventLink[];
}

export interface LiveEventsResponse {
  events: LiveEvent[];
  nextPollSec?: number;
}

export interface LiveEventEntity {
  id: string;
  kind: string;
  name: string;
  short?: string;
  abbr?: string;
  logo?: string;
  league?: string;
  color?: string;
}

export interface LiveEventEntitiesResponse {
  entities: LiveEventEntity[];
}

export interface LiveEventStandingsResponse {
  tables: LiveEventTable[];
}

export interface LiveFeedMeta {
  id: string;
  title: string;
  minIntervalSec?: number;
  entityKinds?: string[];
}

export interface ScreenMeta {
  id: string;
  title: string;
  icon?: string;
  pages?: Record<string, string>;
}

// Short aliases used throughout the Sports plugin sources.
export type LeagueRef = LiveEventLeague;
export type Competitor = LiveEventCompetitor;
export type RankingRow = LiveEventRankRow;
export type Probability = LiveEventProbability;
export type ProbabilityPoint = LiveEventProbabilityPoint;
export type Broadcast = LiveEventBroadcast;
export type MatchHints = LiveEventMatchHints;
export type GenericTable = LiveEventTable;
export type EventPlay = LiveEventPlay;
export type EventLink = LiveEventLink;
export type LiveEntity = LiveEventEntity;
export type EventsResponse = LiveEventsResponse;
export type EntitiesResponse = LiveEventEntitiesResponse;
export type StandingsResponse = LiveEventStandingsResponse;
export type LiveFeedContribution = LiveFeedMeta;
export type ScreenContribution = ScreenMeta;
export type HostFetchBatchResult = HostFetchManyResult;

// Hosted QuickJS request / response / globalThis.ether host bindings.
export interface HostedRequest {
  method?: string;
  path: string;
  query?: Record<string, string | string[]>;
  headers?: Record<string, string>;
  body?: unknown;
  settings?: Record<string, unknown>;
}

export interface HostedResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

export interface HostedEtherGlobal {
  settings: {
    get(): Record<string, unknown>;
  };
  kv: {
    get(key: string): string | null;
    put(key: string, value: string): void;
    delete(key: string): void;
    list?(prefix?: string): string[];
  };
  http: {
    fetch(req: HostFetchRequest): HostFetchResponse;
    fetchMany?(
      reqs: HostFetchRequest[],
      opts?: HostFetchManyOptions,
    ): HostFetchBatchResult[];
  };
  log?(level: string, message: string, fields?: Record<string, unknown>): void;
}
