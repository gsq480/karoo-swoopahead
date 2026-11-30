// Magpie swooping spots: the rules, with no imports, so tools/check.mjs can run
// them in bare node. store.ts binds them to the database.
//
// A spot is one bird's patch. A report (a tap on a Karoo, a pin on the website,
// a spot added by hand, an imported record) within mergeM of a spot joins it;
// anything further makes a spot. The service decides which spots are live, so
// the Karoo holds no rules of its own.

export type SwoopSource = "karoo" | "web" | "hand" | "datavic" | "magpiealert";
export type SwoopStatus = "active" | "quiet" | "removed";

export type SwoopSpot = {
  id: number;
  lat: number;
  lng: number;
  name: string | null;
  status: SwoopStatus;
  quiet_season: number | null;
  first_report: string;
  last_report: string;
  reports: number;
  held: number; // 1 while a website report waits to be confirmed
};

export type SwoopReport = {
  install: string | null; // a random id the sender made once; never sent back out
  lat: number;
  lng: number;
  headingDeg?: number | null;
  at: string; // ISO UTC
  source: SwoopSource;
  uid: string;
  name?: string | null;
  activity?: string | null;
  aggressive?: boolean; // the reporter said the bird was aggressive
};

export const ACTIVITIES = ["cycling", "walking", "running", "other"];

// Which spots warn a Karoo: only active ones, active and maybe, or every known one.
export type WarnFor = "active" | "maybe" | "all";
export const WARN_FOR: WarnFor[] = ["active", "maybe", "all"];

export type SwoopRules = {
  alerts: boolean;
  seasonMonths: number[]; // 1 to 12, local to the rider
  keepSeasons: number;
  mergeM: number;
  activeDays: number; // a report this recent makes a spot active
  maybeDays: number; // this recent, maybe
  warnFor: WarnFor;
};

// How lively a spot is: a (active), m (maybe) or q (quiet).
export type Grade = "a" | "m" | "q";

export const MAX_SPOTS = 400; // about 28 KB of JSON, under the Karoo relay's 100 KB
export const TIME_ZONE = "Australia/Sydney";

// Reports must fall inside this box: the mainland, Tasmania and the near islands.
export const AUSTRALIA = { south: -44.5, north: -9.5, west: 112, east: 154.5 };

export function inAustralia(lat: number, lng: number): boolean {
  return lat >= AUSTRALIA.south && lat <= AUSTRALIA.north && lng >= AUSTRALIA.west && lng <= AUSTRALIA.east;
}

export function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// The local year and month of a moment, in the rider's time zone: the season
// is a local thing, and 1 August starts at local midnight.
export function localYearMonth(when: Date | string, timeZone = TIME_ZONE): { year: number; month: number } {
  const d = localClock(when, timeZone);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

// The map and the Karoo turn a moment into a local date for every spot, so
// this is the hot path. Making an Intl formatter costs far more than using
// one, so there is one per zone, and a zone's offset from UTC is worked out
// once per UTC day. On a day the clocks change it is worked out every time.
const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
const dayOffsets = new Map<string, Map<number, number>>();

function offsetAt(ms: number, timeZone: string): number {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
    formatters.set(timeZone, f);
  }
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60_000) * 60_000;
}

function zoneOffset(ms: number, timeZone: string): number {
  let days = dayOffsets.get(timeZone);
  if (!days) dayOffsets.set(timeZone, (days = new Map()));
  const day = Math.floor(ms / DAY_MS);
  let off = days.get(day);
  if (off === undefined) {
    const a = offsetAt(day * DAY_MS, timeZone);
    off = a === offsetAt(day * DAY_MS + DAY_MS - 1, timeZone) ? a : NaN; // NaN: the clocks change this day
    days.set(day, off);
  }
  return Number.isNaN(off) ? offsetAt(ms, timeZone) : off;
}

// The zone's offset from UTC over a span of time, as the moments it changes:
// the offset before the first change, then each change and the offset after
// it. The database uses this to turn a stored moment into a local day itself,
// so a request never does that once per spot. Found by checking every week
// and narrowing each change down to the minute, which takes about a hundred
// lookups for two years.
export type OffsetSpan = { first: number; changes: { at: string; minutes: number }[] };
export function offsetSpan(fromMs: number, toMs: number, timeZone = TIME_ZONE): OffsetSpan {
  const WEEK = 7 * DAY_MS, MIN = 60_000;
  const at = (ms: number) => offsetAt(ms, timeZone) / MIN;
  const first = at(fromMs);
  const changes: OffsetSpan["changes"] = [];
  let prev = first;
  for (let lo = fromMs; lo < toMs; lo += WEEK) {
    const hi = Math.min(lo + WEEK, toMs);
    if (at(hi) === prev) continue;
    let a = lo, b = hi; // the change falls in (a, b]
    while (b - a > MIN) {
      const mid = Math.floor((a + b) / 2 / MIN) * MIN;
      if (mid <= a) break;
      if (at(mid) === prev) a = mid; else b = mid;
    }
    prev = at(b);
    changes.push({ at: new Date(b).toISOString(), minutes: prev });
  }
  return { first, changes };
}

// A Date whose UTC fields read as the local wall clock.
function localClock(when: Date | string, timeZone: string): Date {
  const ms = typeof when === "string" ? Date.parse(when) : when.getTime();
  if (!Number.isFinite(ms)) throw new RangeError(`not a date: ${String(when)}`);
  return new Date(ms + zoneOffset(ms, timeZone));
}

export function inSeason(now: Date, rules: SwoopRules): boolean {
  return rules.alerts && rules.seasonMonths.includes(localYearMonth(now).month);
}

// Known means it belongs on the map: not removed, not marked quiet for this
// season, and reported within keepSeasons seasons (magpies come back to the
// same trees, so last year's spot still counts by default).
export function isKnown(spot: SwoopSpot, now: Date, rules: SwoopRules, cut = knownCut(now, rules)): boolean {
  if (spot.status === "removed") return false;
  if (spot.status === "quiet" && spot.quiet_season === cut.year) return false;
  return spot.last_report >= cut.since;
}

// What isKnown compares against, worked out once so a list of spots, or a
// database query, can use it: this local year, and the moment the oldest
// season that still counts began (local midnight on 1 January). Dates are
// stored as toISOString() gives them, so they compare as strings.
export type KnownCut = { year: number; since: string };
export function knownCut(now: Date, rules: SwoopRules, timeZone = TIME_ZONE): KnownCut {
  const year = localYearMonth(now, timeZone).year;
  return { year, since: localMidnight(Date.UTC(year - rules.keepSeasons + 1, 0, 1), timeZone) };
}

// Local midnight at the start of the season now in, or null out of season
// (or when every month is a season month, so there is no start). The season
// starts on the 1st of the earliest month in the unbroken run of season
// months that leads up to now, so 11,12,1 in January started last November.
export function seasonStart(now: Date, rules: SwoopRules, timeZone = TIME_ZONE): string | null {
  let { year, month } = localYearMonth(now, timeZone);
  if (!rules.seasonMonths.includes(month)) return null;
  for (let steps = 0; ; steps++) {
    if (steps === 11) return null;
    const prev = month === 1 ? 12 : month - 1;
    if (!rules.seasonMonths.includes(prev)) break;
    if (prev === 12) year--;
    month = prev;
  }
  return localMidnight(Date.UTC(year, month - 1, 1), timeZone);
}

// The moment a local wall-clock midnight happened, as an ISO string. The wall
// time less the offset in force then; no Australian zone changes its clocks
// at midnight, so the offset either side of it is the same.
function localMidnight(wall: number, timeZone: string): string {
  return new Date(wall - zoneOffset(wall - zoneOffset(wall, timeZone), timeZone)).toISOString();
}

// The moments grading compares a spot's last report against, worked out once
// so a list of spots, or a database query, can use them. A spot reported
// since active is active, since maybe is maybe, otherwise quiet.
//
// In the first maybeDays of a season every known spot counts as at least
// maybe, because magpies come back to the same trees and nobody has ridden
// past most of them yet. A report since aggressive that said the bird was
// aggressive makes the spot aggressive: this season's reports, or the maybe
// window's if that reaches back further. warn is the cut for warnFor.
export type GradeCut = { active: string; maybe: string; aggressive: string; warn: string };
export function gradeCut(now: Date, rules: SwoopRules, cut = knownCut(now, rules)): GradeCut {
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
  const active = ago(rules.activeDays);
  let maybe = ago(rules.maybeDays);
  const start = seasonStart(now, rules);
  if (start && now.getTime() - Date.parse(start) < rules.maybeDays * DAY_MS && cut.since < maybe) maybe = cut.since;
  const aggressive = start && start < maybe ? start : maybe;
  const warn = rules.warnFor === "active" ? active : rules.warnFor === "maybe" ? maybe : cut.since;
  return { active, maybe, aggressive, warn };
}

export function grade(spot: SwoopSpot, g: GradeCut): Grade {
  return spot.last_report >= g.active ? "a" : spot.last_report >= g.maybe ? "m" : "q";
}

// The spots with an aggressive report since the cut, from a list of reports.
export function aggressiveSpots(reports: { spot_id: number; at: string; aggressive: number }[], g: GradeCut): Set<number> {
  return new Set(reports.filter((r) => r.aggressive && r.at >= g.aggressive).map((r) => r.spot_id));
}

// Live means the Karoo warns for it: known, in season, not held waiting to be
// confirmed, and reported recently enough for warnFor.
export function isLive(spot: SwoopSpot, now: Date, rules: SwoopRules, cut = knownCut(now, rules), g = gradeCut(now, rules, cut)): boolean {
  return !spot.held && inSeason(now, rules) && isKnown(spot, now, rules, cut) && spot.last_report >= g.warn;
}

// A spot made by a website report is held: it shows on the map as unconfirmed
// and warns nobody. It is confirmed by the admin, by a tap from a Karoo, or by
// a website report on a later day. A second website report on the same day does
// not count, because it is most likely the same person again.
export function confirmsHeld(spot: SwoopSpot, report: SwoopReport): boolean {
  if (report.source !== "web") return true;
  return localDay(report.at) > localDay(spot.last_report);
}

// Live spots nearest a position first, capped. With no position, the newest.
export function liveSpots(
  spots: SwoopSpot[], now: Date, rules: SwoopRules, at?: { lat: number; lng: number }, cap = MAX_SPOTS,
): SwoopSpot[] {
  const cut = knownCut(now, rules), g = gradeCut(now, rules, cut);
  const live = spots.filter((s) => isLive(s, now, rules, cut, g));
  if (at) {
    const dist = new Map(live.map((s) => [s.id, haversineM(at.lat, at.lng, s.lat, s.lng)]));
    live.sort((a, b) => dist.get(a.id)! - dist.get(b.id)!);
  } else {
    live.sort((a, b) => b.last_report.localeCompare(a.last_report));
  }
  return live.slice(0, cap);
}

export function validReport(r: SwoopReport): boolean {
  return (
    Number.isFinite(r.lat) && Math.abs(r.lat) <= 90 &&
    Number.isFinite(r.lng) && Math.abs(r.lng) <= 180 &&
    typeof r.uid === "string" && r.uid.length >= 8 && r.uid.length <= 80 &&
    !Number.isNaN(Date.parse(r.at))
  );
}

// A report from a stranger must also be in Australia and recent: not from the
// future, and no older than a Karoo could have held it with no link.
export function plausibleReport(r: SwoopReport, now: Date, maxAgeDays = 60): boolean {
  if (!validReport(r) || !inAustralia(r.lat, r.lng)) return false;
  const age = now.getTime() - Date.parse(r.at);
  return age > -24 * 3_600_000 && age < maxAgeDays * 24 * 3_600_000;
}

// The local day of a moment, YYYY-MM-DD.
export function localDay(when: string): string {
  return localClock(when, TIME_ZONE).toISOString().slice(0, 10);
}

// What the Karoo is sent: short keys, positions to a metre, dates to the day,
// the grade, and ag 1 for an aggressive bird.
export function forKaroo(s: SwoopSpot, g: GradeCut, aggressive: boolean): {
  id: number; lat: number; lng: number; name: string | null; last: string; n: number; g: Grade; ag: number;
} {
  return {
    id: s.id,
    lat: Math.round(s.lat * 1e5) / 1e5,
    lng: Math.round(s.lng * 1e5) / 1e5,
    name: s.name,
    last: localDay(s.last_report),
    n: s.reports,
    g: grade(s, g),
    ag: aggressive ? 1 : 0,
  };
}

// The first letter of what most of a spot's reporters were doing (c, w, r or
// o), or null when none said. A tie goes to the first in the alphabet.
export function mostlyDoing(activities: (string | null | undefined)[]): string | null {
  const n = new Map<string, number>();
  for (const a of activities) if (a) n.set(a, (n.get(a) ?? 0) + 1);
  let best: string | null = null;
  for (const [a, k] of n) if (best === null || k > n.get(best)! || (k === n.get(best)! && a < best)) best = a;
  return best ? best[0] : null;
}

// What the public map is sent: position to about 10 m, the day, the count,
// 1 if the spot is still waiting to be confirmed, the grade, 1 for an
// aggressive bird, and what most reporters were doing.
export type MapSpot = [number, number, string, number, number, Grade, number, string | null];
export function forMap(s: SwoopSpot, g: GradeCut, aggressive: boolean, doing: string | null): MapSpot {
  return [Math.round(s.lat * 1e4) / 1e4, Math.round(s.lng * 1e4) / 1e4, localDay(s.last_report), s.reports, s.held ? 1 : 0,
    grade(s, g), aggressive ? 1 : 0, doing];
}
