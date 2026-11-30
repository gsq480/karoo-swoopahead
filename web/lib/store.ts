// The rules in swoop-core.ts, bound to the database. Written against the small
// part of Cloudflare D1 they use, so tools/check.mjs can hand in a stand-in.

import {
  confirmsHeld, haversineM, localYearMonth, MAX_SPOTS, offsetSpan, WARN_FOR,
  type GradeCut, type KnownCut, type OffsetSpan, type SwoopReport, type SwoopRules, type SwoopSource, type SwoopSpot, type WarnFor,
} from "./swoop-core.ts";

type Stmt = {
  bind(...args: unknown[]): Stmt;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { last_row_id: number; changes: number } }>;
};
export type Db = { prepare(sql: string): Stmt };

const SPOT_COLS = "id, lat, lng, name, status, quiet_season, first_report, last_report, reports, held";

// What a setting is when nobody has changed it. Every key here shows on the
// admin page; a key not here is refused.
export const DEFAULTS: Record<string, string> = {
  alerts: "on",
  season_months: "8,9,10,11",
  keep_seasons: "2",
  merge_m: "150",
  sync_min: "30",
  reports_per_hour: "12",
  hold_web_reports: "on",
  active_days: "14",
  maybe_days: "42",
  warn_for: "maybe",
  tip_url: "",
};

// The values the admin page offers for the settings picked from a list.
export const CHOICES: Record<string, string[]> = {
  alerts: ["on", "off"],
  hold_web_reports: ["on", "off"],
  active_days: ["7", "14", "21", "28"],
  maybe_days: ["28", "42", "56", "84"],
  warn_for: WARN_FOR,
};

export async function readSettings(db: Db): Promise<Record<string, string>> {
  const rows = (await db.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>()).results;
  const out = { ...DEFAULTS };
  for (const r of rows) if (r.key in DEFAULTS) out[r.key] = r.value;
  return out;
}

// Null when the value is fine, otherwise what is wrong with it.
export function settingProblem(key: string, value: string): string | null {
  const whole = (min: number, max: number) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= min && n <= max ? null : `a whole number from ${min} to ${max}`;
  };
  if (key in CHOICES) return CHOICES[key].includes(value) ? null : `one of ${CHOICES[key].join(", ")}`;
  switch (key) {
    case "season_months": {
      const months = value.split(",").map((m) => Number(m.trim()));
      return months.length > 0 && months.every((m) => Number.isInteger(m) && m >= 1 && m <= 12)
        ? null : "month numbers from 1 to 12, with commas between";
    }
    case "keep_seasons": return whole(1, 10);
    case "merge_m": return whole(20, 1000);
    case "sync_min": return whole(5, 240);
    case "reports_per_hour": return whole(1, 500);
    case "tip_url": return value === "" || /^https:\/\/[^\s]{4,200}$/.test(value) ? null : "empty, or an address starting https://";
    default: return "not a setting";
  }
}

// Null when the settings make sense together, otherwise what is wrong and
// which key to show it against.
export function settingsProblem(s: Record<string, string>): { key: string; problem: string } | null {
  if (Number(s.active_days) >= Number(s.maybe_days)) return { key: "maybe_days", problem: "more days than Swooping now" };
  return null;
}

export async function writeSetting(db: Db, key: string, value: string): Promise<void> {
  await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value).run();
}

export function rulesFrom(s: Record<string, string>): SwoopRules {
  return {
    alerts: s.alerts === "on",
    seasonMonths: s.season_months.split(",").map((m) => Number(m.trim())).filter((m) => m >= 1 && m <= 12),
    keepSeasons: Number(s.keep_seasons),
    mergeM: Number(s.merge_m),
    activeDays: Number(s.active_days),
    maybeDays: Number(s.maybe_days),
    warnFor: (WARN_FOR.includes(s.warn_for as WarnFor) ? s.warn_for : DEFAULTS.warn_for) as WarnFor,
  };
}

export async function allSpots(db: Db): Promise<SwoopSpot[]> {
  return (await db.prepare(`SELECT ${SPOT_COLS} FROM spots`).all<SwoopSpot>()).results;
}

// isKnown as SQL, so the database hands back only the spots the map shows.
// Binds the cut's year, then its since. tools/check.mjs holds the two equal.
const KNOWN_SQL = "status != 'removed' AND NOT (status = 'quiet' AND COALESCE(quiet_season, 0) = ?) AND last_report >= ?";

// grade() as SQL. Binds the grade cut's active, then its maybe.
const GRADE_SQL = "CASE WHEN last_report >= ? THEN 'a' WHEN last_report >= ? THEN 'm' ELSE 'q' END";

// aggressiveSpots() as SQL, 1 or 0 for the spot whose id is col. Binds the
// grade cut's aggressive. The index on reports(spot_id, at) finds the rows.
const aggressiveSql = (col: string) =>
  `CASE WHEN EXISTS (SELECT 1 FROM reports r WHERE r.spot_id = ${col} AND r.aggressive = 1 AND r.at >= ?) THEN 1 ELSE 0 END`;

// mostlyDoing() as SQL, for the spot whose id is col. No binds.
const doingSql = (col: string) =>
  `(SELECT substr(r.activity, 1, 1) FROM reports r WHERE r.spot_id = ${col} AND r.activity IS NOT NULL
     GROUP BY r.activity ORDER BY COUNT(*) DESC, r.activity LIMIT 1)`;

// SQL for the local day of a stored moment, given the zone's offsets over the
// span the spots can fall in. Its binds go where the SQL sits.
function localDaySql(col: string, span: OffsetSpan): { sql: string; binds: unknown[] } {
  const mod = (m: number) => `${m >= 0 ? "+" : ""}${m} minutes`;
  if (!span.changes.length) return { sql: `date(${col}, ?)`, binds: [mod(span.first)] };
  const binds: unknown[] = [];
  let sql = "CASE";
  let before = span.first;
  for (const c of span.changes) { sql += ` WHEN ${col} < ? THEN ?`; binds.push(c.at, mod(before)); before = c.minutes; }
  return { sql: `date(${col}, ${sql} ELSE ? END)`, binds: [...binds, mod(before)] };
}

// The offsets for every spot that can be known: from the oldest season that
// counts to a day past now, the furthest ahead a report may be dated.
function knownSpan(cut: KnownCut, now: Date): OffsetSpan {
  return offsetSpan(Date.parse(cut.since), now.getTime() + 2 * 86_400_000);
}

// The answers below are built by the database as one JSON text, because a
// request may use only 10 ms of CPU and thousands of spots handled one at a
// time in the code take more. tools/check.mjs holds each one equal to the
// rules in swoop-core.ts (forMap, forKaroo, liveSpots, isKnown, grade,
// aggressiveSpots, mostlyDoing).

// The public map's spots, as forMap writes them: known ones only.
export async function mapSpotsJson(db: Db, cut: KnownCut, g: GradeCut, now: Date): Promise<string> {
  const day = localDaySql("last_report", knownSpan(cut, now));
  const row = await db.prepare(
    `SELECT json_group_array(json_array(round(lat, 4), round(lng, 4), ${day.sql}, reports, CASE WHEN held THEN 1 ELSE 0 END,
              ${GRADE_SQL}, ${aggressiveSql("spots.id")}, ${doingSql("spots.id")})) AS j
       FROM spots WHERE ${KNOWN_SQL}`,
  ).bind(...day.binds, g.active, g.maybe, g.aggressive, cut.year, cut.since).first<{ j: string }>();
  return row?.j ?? "[]";
}

// What a Karoo is sent, as forKaroo writes it: the live spots nearest a
// position, at most cap of them, nearest first. Live here leaves out the
// season, which the route checks first. Distance is flat-earth with
// longitude squeezed for the latitude, which agrees with the true distance
// closely enough at the size of a Karoo's box.
export async function karooSpotsJson(
  db: Db, at: { lat: number; lng: number }, boxDeg: number, cut: KnownCut, g: GradeCut, now: Date, cap = MAX_SPOTS,
): Promise<string> {
  const day = localDaySql("last_report", knownSpan(cut, now));
  const squeeze = Math.cos((at.lat * Math.PI) / 180) ** 2;
  const row = await db.prepare(
    `SELECT json_group_array(json_object('id', id, 'lat', round(lat, 5), 'lng', round(lng, 5), 'name', name,
              'last', ${day.sql}, 'n', reports, 'g', ${GRADE_SQL}, 'ag', ${aggressiveSql("s.id")}) ORDER BY d) AS j
       FROM (SELECT *, (lat - ?) * (lat - ?) + (lng - ?) * (lng - ?) * ? AS d FROM spots
              WHERE held = 0 AND ${KNOWN_SQL} AND last_report >= ? AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?
              ORDER BY d LIMIT ?) s`,
  ).bind(...day.binds, g.active, g.maybe, g.aggressive, at.lat, at.lat, at.lng, at.lng, squeeze, cut.year, cut.since, g.warn,
    at.lat - boxDeg, at.lat + boxDeg, at.lng - boxDeg, at.lng + boxDeg, cap).first<{ j: string }>();
  return row?.j ?? "[]";
}

// What the admin page draws: every spot, removed ones too, newest first, as
// [id, lat, lng, name, status, last report's UTC day, reports, held, known,
// live, grade, aggressive]; held, known, live and aggressive are 1 or 0.
// Arrays, not objects, because the Worker's CPU grows with the reply's size.
// D1 caps a value at 2 MB, about 20,000 spots.
export async function adminSpotsJson(db: Db, cut: KnownCut, g: GradeCut, season: boolean): Promise<string> {
  const row = await db.prepare(
    `SELECT json_group_array(json_array(id, round(lat, 5), round(lng, 5), name, status, substr(last_report, 1, 10),
              reports, held, k, CASE WHEN ? AND k = 1 AND held = 0 AND last_report >= ? THEN 1 ELSE 0 END,
              ${GRADE_SQL}, ${aggressiveSql("s.id")}) ORDER BY last_report DESC) AS j
       FROM (SELECT *, CASE WHEN ${KNOWN_SQL} THEN 1 ELSE 0 END AS k FROM spots) s`,
  ).bind(season ? 1 : 0, g.warn, g.active, g.maybe, g.aggressive, cut.year, cut.since).first<{ j: string }>();
  return row?.j ?? "[]";
}

export async function spotById(db: Db, id: number): Promise<SwoopSpot | null> {
  return db.prepare(`SELECT ${SPOT_COLS} FROM spots WHERE id = ?`).bind(id).first<SwoopSpot>();
}

// Store one report and return its spot. A uid seen before changes nothing, so
// a Karoo can resend a tap until it hears back. A removed or quiet spot that
// gets a fresh report is active again: someone was just swooped there.
//
// hold: a new spot made by this report waits to be confirmed. cancel: an undo
// code kept with the report.
export async function addReport(
  db: Db, r: SwoopReport, mergeM: number, opts: { hold?: boolean; cancel?: string | null } = {},
): Promise<{ spot: SwoopSpot; created: boolean; repeat: boolean }> {
  const seen = await db.prepare("SELECT spot_id FROM reports WHERE uid = ?").bind(r.uid).first<{ spot_id: number }>();
  if (seen) return { spot: (await spotById(db, seen.spot_id))!, created: false, repeat: true };

  const at = new Date(r.at).toISOString();
  const box = (mergeM / 111_000) * 1.6; // wide enough for the longitude squeeze at Australia's latitudes
  let nearest: SwoopSpot | undefined;
  let nearestM = Infinity;
  const close = (await db.prepare(
    `SELECT ${SPOT_COLS} FROM spots WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`,
  ).bind(r.lat - box, r.lat + box, r.lng - box, r.lng + box).all<SwoopSpot>()).results;
  for (const s of close) {
    const m = haversineM(r.lat, r.lng, s.lat, s.lng);
    if (m <= mergeM && m < nearestM) { nearest = s; nearestM = m; }
  }

  const name = r.name?.trim().slice(0, 60) || null;
  let spotId: number;
  if (nearest) {
    spotId = nearest.id;
    const held = nearest.held && !confirmsHeld(nearest, r) ? 1 : 0;
    await db.prepare(
      `UPDATE spots SET status = 'active', quiet_season = NULL, reports = reports + 1,
         first_report = MIN(first_report, ?), last_report = MAX(last_report, ?),
         name = COALESCE(name, ?), held = ?
       WHERE id = ?`,
    ).bind(at, at, name, held, spotId).run();
  } else {
    spotId = Number((await db.prepare(
      "INSERT INTO spots (lat, lng, name, first_report, last_report, held) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(r.lat, r.lng, name, at, at, opts.hold ? 1 : 0).run()).meta.last_row_id);
  }
  await db.prepare(
    `INSERT INTO reports (spot_id, install, lat, lng, heading_deg, at, source, uid, activity, aggressive, cancel)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(spotId, r.install, r.lat, r.lng, r.headingDeg ?? null, at, r.source, r.uid, r.activity ?? null,
    r.aggressive ? 1 : 0, opts.cancel ?? null).run();
  return { spot: (await spotById(db, spotId))!, created: !nearest, repeat: false };
}

// Take one report back. The sender proves it is theirs with the undo code the
// website was given, or with the Karoo's own install id, and only within the
// time allowed. The spot loses the report; a spot left with none is deleted.
export async function removeReport(
  db: Db, uid: string, proof: { cancel?: string; install?: string }, maxAgeMs: number, now: Date,
): Promise<"removed" | "not-found" | "too-late"> {
  const row = await db.prepare("SELECT id, spot_id, install, cancel, created_at FROM reports WHERE uid = ?").bind(uid)
    .first<{ id: number; spot_id: number; install: string | null; cancel: string | null; created_at: string }>();
  if (!row) return "not-found";
  const mine = (proof.cancel && row.cancel && proof.cancel === row.cancel) || (proof.install && row.install && proof.install === row.install);
  if (!mine) return "not-found";
  if (now.getTime() - Date.parse(row.created_at) > maxAgeMs) return "too-late";
  await db.prepare("DELETE FROM reports WHERE id = ?").bind(row.id).run();
  const left = await db.prepare("SELECT COUNT(*) AS n, MIN(at) AS first, MAX(at) AS last FROM reports WHERE spot_id = ?").bind(row.spot_id)
    .first<{ n: number; first: string | null; last: string | null }>();
  if (!left || left.n === 0) await db.prepare("DELETE FROM spots WHERE id = ?").bind(row.spot_id).run();
  else await db.prepare("UPDATE spots SET reports = ?, first_report = ?, last_report = ? WHERE id = ?").bind(left.n, left.first, left.last, row.spot_id).run();
  return "removed";
}

// Outside records brought in through admin/import, which the admin page can
// count and take out again by where they came from.
export const OUTSIDE_SOURCES: SwoopSource[] = ["datavic", "magpiealert"];

export async function sourceCounts(db: Db): Promise<{ source: SwoopSource; reports: number; spots: number }[]> {
  const found = (await db.prepare(
    `SELECT source, COUNT(*) AS reports, COUNT(DISTINCT spot_id) AS spots FROM reports
      WHERE source IN (${OUTSIDE_SOURCES.map(() => "?").join(", ")}) GROUP BY source`,
  ).bind(...OUTSIDE_SOURCES).all<{ source: SwoopSource; reports: number; spots: number }>()).results;
  return OUTSIDE_SOURCES.map((source) => found.find((f) => f.source === source) ?? { source, reports: 0, spots: 0 });
}

// Delete every report from one outside source. A spot with no other reports
// goes too; a spot a rider also reported keeps the rider's reports, with its
// count and dates put right. Running the import again puts them back.
export async function removeSource(db: Db, source: SwoopSource): Promise<{ reports: number; spots: number }> {
  const before = await db.prepare("SELECT COUNT(*) AS n FROM reports WHERE source = ?").bind(source).first<{ n: number }>();
  const only = `FROM spots WHERE id IN (SELECT spot_id FROM reports WHERE source = ?)
       AND id NOT IN (SELECT spot_id FROM reports WHERE source != ?)`;
  // Counted first: D1's change count also takes in the reports a deleted spot carries with it.
  const gone = await db.prepare(`SELECT COUNT(*) AS n ${only}`).bind(source, source).first<{ n: number }>();
  await db.prepare(`DELETE ${only}`).bind(source, source).run();
  await db.prepare("DELETE FROM reports WHERE source = ?").bind(source).run();
  await db.prepare(
    `UPDATE spots SET
       reports = (SELECT COUNT(*) FROM reports r WHERE r.spot_id = spots.id),
       first_report = (SELECT MIN(at) FROM reports r WHERE r.spot_id = spots.id),
       last_report = (SELECT MAX(at) FROM reports r WHERE r.spot_id = spots.id)
     WHERE reports != (SELECT COUNT(*) FROM reports r WHERE r.spot_id = spots.id)`,
  ).run();
  return { reports: before?.n ?? 0, spots: gone?.n ?? 0 };
}

// The admin says a held spot is real.
export async function approveSpot(db: Db, id: number): Promise<void> {
  await db.prepare("UPDATE spots SET held = 0 WHERE id = ?").bind(id).run();
}

export async function quietSpot(db: Db, id: number, now: Date): Promise<void> {
  await db.prepare("UPDATE spots SET status = 'quiet', quiet_season = ? WHERE id = ? AND status != 'removed'")
    .bind(localYearMonth(now).year, id).run();
}

export async function wakeSpot(db: Db, id: number): Promise<void> {
  await db.prepare("UPDATE spots SET status = 'active', quiet_season = NULL WHERE id = ?").bind(id).run();
}

export async function removeSpot(db: Db, id: number): Promise<void> {
  await db.prepare("UPDATE spots SET status = 'removed', quiet_season = NULL WHERE id = ?").bind(id).run();
}

export async function renameSpot(db: Db, id: number, name: string): Promise<void> {
  await db.prepare("UPDATE spots SET name = ? WHERE id = ?").bind(name.trim().slice(0, 60) || null, id).run();
}

// Count one more go for a key in this hour, and say whether it is still within
// the limit. Rows from earlier days are cleared as it goes, so nothing about a
// sender outlives the day.
export async function withinLimit(db: Db, key: string, limit: number, now: Date): Promise<boolean> {
  const hour = now.toISOString().slice(0, 13);
  await db.prepare("DELETE FROM limits WHERE hour < ?").bind(new Date(now.getTime() - 24 * 3_600_000).toISOString().slice(0, 13)).run();
  await db.prepare("INSERT INTO limits (key, hour, n) VALUES (?, ?, 1) ON CONFLICT(key, hour) DO UPDATE SET n = n + 1")
    .bind(key, hour).run();
  const row = await db.prepare("SELECT n FROM limits WHERE key = ? AND hour = ?").bind(key, hour).first<{ n: number }>();
  return (row?.n ?? 1) <= limit;
}
