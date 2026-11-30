#!/usr/bin/env node
// Checks for the swooping spot rules (lib/swoop-core.ts) and their storage
// (lib/store.ts), runnable in bare node:
//
//   node web/tools/check.mjs
//
// A Karoo trusts whatever the service sends, so these prove what it sends: a
// report joins the spot it belongs to, a resent tap counts once, the season and
// the keep-seasons rule decide what is live, a stranger's report must be recent
// and in Australia, and the answer stays under the Karoo relay's cap.
//
// The storage runs against node's own SQLite behind a stand-in with the same
// shape as Cloudflare D1, on the real schema.sql.

import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { jsonWith } from "../lib/http.ts";

import {
  aggressiveSpots, confirmsHeld, forKaroo, forMap, grade, gradeCut, haversineM, inAustralia, inSeason, isKnown, isLive, knownCut,
  liveSpots, localDay, localYearMonth, mostlyDoing, offsetSpan, plausibleReport, seasonStart, validReport, MAX_SPOTS,
} from "../lib/swoop-core.ts";
import {
  CHOICES, DEFAULTS, addReport, adminSpotsJson, allSpots, approveSpot, karooSpotsJson, mapSpotsJson, quietSpot, readSettings,
  removeReport, removeSource, removeSpot, renameSpot, rulesFrom, settingProblem, settingsProblem, sourceCounts, wakeSpot,
  withinLimit, writeSetting,
} from "../lib/store.ts";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "pass" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
  if (!ok) failures++;
}

// node's SQLite, dressed as D1: prepare().bind().first() / all() / run().
function d1(sqlite) {
  return {
    prepare(sql) {
      const make = (args) => ({
        bind: (...more) => make(more),
        first: async () => sqlite.prepare(sql).get(...args) ?? null,
        all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
        run: async () => {
          const r = sqlite.prepare(sql).run(...args);
          return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
        },
      });
      return make([]);
    },
  };
}
const schema = await readFile(resolve(WEB, "schema.sql"), "utf8");
function freshDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schema);
  return { db: d1(sqlite), sqlite };
}

// warnFor all, so the older checks of what is live are about the season and
// the keep-seasons rule alone; "grades" checks the grading.
const RULES = { alerts: true, seasonMonths: [8, 9, 10, 11], keepSeasons: 2, mergeM: 150, activeDays: 14, maybeDays: 42, warnFor: "all" };
const cuts = (now, rules) => { const cut = knownCut(now, rules); return [cut, gradeCut(now, rules, cut)]; };
const HERE = { lat: -35.3, lng: 149.1 }; // central Canberra
const north = (m) => ({ lat: HERE.lat + m / 111_320, lng: HERE.lng });
const tap = (uid, pos, at, extra = {}) => ({ install: "install-1", ...pos, at, source: "karoo", uid, ...extra });

console.log("distance");
check("100 m north measures 100 m", Math.abs(haversineM(HERE.lat, HERE.lng, north(100).lat, HERE.lng) - 100) < 0.5);
check("same point measures 0", haversineM(HERE.lat, HERE.lng, HERE.lat, HERE.lng) === 0);

console.log("reports and spots");
{
  const { db, sqlite } = freshDb();
  const first = await addReport(db, tap("tap-aaaaaaa1", HERE, "2026-10-01T22:00:00Z"), RULES.mergeM);
  check("first report makes a spot", first.created && !first.repeat && first.spot.reports === 1);

  const again = await addReport(db, tap("tap-aaaaaaa1", HERE, "2026-10-01T22:00:00Z"), RULES.mergeM);
  check("the same tap resent counts once", again.repeat && again.spot.reports === 1 && (await allSpots(db)).length === 1);

  const near = await addReport(db, tap("tap-aaaaaaa2", north(120), "2026-10-09T22:00:00Z", { install: "install-2" }), RULES.mergeM);
  check("a report 120 m away joins the spot", !near.created && near.spot.id === first.spot.id && near.spot.reports === 2);
  check("the spot stays where it was first reported", near.spot.lat === HERE.lat);
  check("last report moves forward", near.spot.last_report === "2026-10-09T22:00:00.000Z");

  const early = await addReport(db, tap("tap-aaaaaaa3", north(40), "2026-09-01T22:00:00Z"), RULES.mergeM);
  check("an older report moves first report back, not last", early.spot.first_report === "2026-09-01T22:00:00.000Z"
    && early.spot.last_report === "2026-10-09T22:00:00.000Z");

  const far = await addReport(db, tap("tap-aaaaaaa4", north(400), "2026-10-10T22:00:00Z"), RULES.mergeM);
  check("a report 400 m away makes a second spot", far.created && (await allSpots(db)).length === 2);

  const between = await addReport(db, tap("tap-aaaaaaa5", north(300), "2026-10-11T22:00:00Z"), RULES.mergeM);
  check("a report between two spots joins the nearer", between.spot.id === far.spot.id);

  const east = await addReport(db, tap("tap-aaaaaaa7", { lat: HERE.lat, lng: HERE.lng + 140 / 90_800 }, "2026-10-11T23:00:00Z"), RULES.mergeM);
  check("a report 140 m east joins the spot too", !east.created && east.spot.id === first.spot.id);

  const reports = sqlite.prepare("SELECT COUNT(*) AS n FROM reports").get().n;
  check("every distinct report is kept", reports === 6, `${reports} rows`);

  const named = await addReport(db, { install: null, ...north(2000), at: "2026-10-12T00:00:00Z", source: "hand", uid: "hand-bbbbbbb1", name: "  Northbourne Ave  " }, RULES.mergeM);
  check("a hand spot keeps its trimmed name", named.spot.name === "Northbourne Ave");
  await renameSpot(db, named.spot.id, "  Haig Park  ");
  check("a spot can be renamed", (await allSpots(db)).find((s) => s.id === named.spot.id).name === "Haig Park");

  const now = new Date("2026-10-15T00:00:00Z");
  await removeSpot(db, first.spot.id);
  check("a removed spot is not live", !isLive((await allSpots(db)).find((s) => s.id === first.spot.id), now, RULES));
  check("a removed spot is not sent to a Karoo", !JSON.parse(await karooSpotsJson(db, HERE, 3, ...cuts(now, RULES), now)).some((s) => s.id === first.spot.id));
  const back = await addReport(db, tap("tap-aaaaaaa6", HERE, "2026-10-14T22:00:00Z"), RULES.mergeM);
  check("a fresh report brings a removed spot back", back.spot.id === first.spot.id && back.spot.status === "active" && !back.created);

  await quietSpot(db, far.spot.id, now);
  const quiet = (await allSpots(db)).find((s) => s.id === far.spot.id);
  check("quiet holds for this season", quiet.status === "quiet" && !isLive(quiet, now, RULES));
  check("quiet lapses next season", isLive(quiet, new Date("2027-09-15T00:00:00Z"), RULES));
  await wakeSpot(db, far.spot.id);
  check("wake makes it live again", isLive((await allSpots(db)).find((s) => s.id === far.spot.id), now, RULES));

  check("a spot 500 km away is outside a Karoo's box", !JSON.parse(await karooSpotsJson(db, { lat: HERE.lat + 4.5, lng: HERE.lng }, 3, ...cuts(now, RULES), now)).length);
}

console.log("what counts as live");
{
  const spot = (last, extra = {}) => ({ id: 1, lat: HERE.lat, lng: HERE.lng, name: null, status: "active",
    quiet_season: null, first_report: last, last_report: last, reports: 1, ...extra });
  const oct26 = new Date("2026-10-15T00:00:00Z");
  check("in season, reported this year: live", isLive(spot("2026-09-20T00:00:00Z"), oct26, RULES));
  check("in season, reported last year: live (keep 2)", isLive(spot("2025-10-20T00:00:00Z"), oct26, RULES));
  check("reported two years back: not live (keep 2)", !isLive(spot("2024-10-20T00:00:00Z"), oct26, RULES));
  check("keep 1 drops last year's", !isLive(spot("2025-10-20T00:00:00Z"), oct26, { ...RULES, keepSeasons: 1 }));
  const dec = new Date("2026-12-05T00:00:00Z");
  check("December is out of season", !isLive(spot("2026-11-20T00:00:00Z"), dec, RULES));
  check("out of season a spot stays on the map", isKnown(spot("2026-11-20T00:00:00Z"), dec, RULES));
  check("a removed spot is off the map", !isKnown(spot("2026-11-20T00:00:00Z", { status: "removed" }), dec, RULES));
  check("alerts off: nothing is live", !isLive(spot("2026-09-20T00:00:00Z"), oct26, { ...RULES, alerts: false }));
  check("the season turns at local midnight, not UTC",
    inSeason(new Date("2026-07-31T14:30:00Z"), RULES) && !inSeason(new Date("2026-07-31T13:30:00Z"), RULES));
  check("local year and month read in eastern Australian time", (() => {
    const { year, month } = localYearMonth("2026-12-31T13:30:00Z");
    return year === 2027 && month === 1;
  })());
}

console.log("local dates across the clock changes");
{
  const ref = (iso) => new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(new Date(iso));
  check("daylight saving starts: midnight moves from 14:00 to 13:00 UTC",
    localDay("2026-10-03T13:59:59.999Z") === "2026-10-03" && localDay("2026-10-03T14:00:00.000Z") === "2026-10-04"
    && localDay("2026-10-04T12:59:59.999Z") === "2026-10-04" && localDay("2026-10-04T13:00:00.000Z") === "2026-10-05");
  check("daylight saving ends: midnight moves back to 14:00 UTC",
    localDay("2026-04-04T12:59:59.999Z") === "2026-04-04" && localDay("2026-04-04T13:00:00.000Z") === "2026-04-05"
    && localDay("2026-04-05T13:59:59.999Z") === "2026-04-05" && localDay("2026-04-05T14:00:00.000Z") === "2026-04-06");
  let differ = 0;
  for (const day of ["2026-04-04", "2026-04-05", "2026-10-03", "2026-10-04", "2026-12-31"])
    for (let m = -720; m < 2160; m += 1) {
      const t = new Date(Date.parse(day + "T00:00:00Z") + m * 60_000).toISOString();
      const want = ref(t), ym = localYearMonth(t);
      if (localDay(t) !== want || `${ym.year}-${String(ym.month).padStart(2, "0")}` !== want.slice(0, 7)) differ++;
    }
  check("every minute around the changes matches Intl", differ === 0, `${differ} differ`);
  check("the keep-seasons cut is local midnight on 1 January",
    knownCut(new Date("2026-10-15T00:00:00Z"), RULES).since === "2024-12-31T13:00:00.000Z"
    && knownCut(new Date("2026-10-15T00:00:00Z"), { ...RULES, keepSeasons: 1 }).since === "2025-12-31T13:00:00.000Z");
  const span = offsetSpan(Date.parse("2026-01-01T00:00:00Z"), Date.parse("2027-01-01T00:00:00Z"));
  check("the clock changes found to the minute", span.first === 660 && JSON.stringify(span.changes) === JSON.stringify([
    { at: "2026-04-04T16:00:00.000Z", minutes: 600 }, { at: "2026-10-03T16:00:00.000Z", minutes: 660 }]), JSON.stringify(span));
  const perth = offsetSpan(Date.parse("2026-01-01T00:00:00Z"), Date.parse("2027-01-01T00:00:00Z"), "Australia/Perth");
  check("a zone with no daylight saving has no changes", perth.first === 480 && perth.changes.length === 0);
  const res = jsonWith({ on: true, months: [8] }, "spots", "[[1,2]]");
  check("a reply with database JSON spliced in parses whole",
    JSON.stringify(await res.json()) === JSON.stringify({ on: true, months: [8], spots: [[1, 2]] }));
}

console.log("the database picks what the rules pick");
{
  const { db, sqlite } = freshDb();
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const NOWS = ["2026-08-20T00:00:00Z", "2026-09-30T00:00:00Z", "2026-10-15T00:00:00Z", "2026-12-05T00:00:00Z", "2027-01-10T00:00:00Z"]
    .map((t) => new Date(t));
  const RULESETS = [RULES, { ...RULES, keepSeasons: 1 }, { ...RULES, keepSeasons: 3 },
    { ...RULES, warnFor: "active", activeDays: 7, maybeDays: 28 }, { ...RULES, warnFor: "maybe", activeDays: 21, maybeDays: 84 },
    { ...RULES, warnFor: "maybe", seasonMonths: [11, 12, 1] }];
  const edge = Date.parse("2024-12-31T13:00:00.000Z");
  const insert = sqlite.prepare(`INSERT INTO spots (lat, lng, name, status, quiet_season, first_report, last_report, reports, held)
    VALUES (?, ?, NULL, ?, ?, ?, ?, 1, ?)`);
  const addSpot = (lat, lng, status, quiet, at, held) => Number(insert.run(lat, lng, status, quiet, at, at, held).lastInsertRowid);
  const from = Date.parse("2023-06-01T00:00:00Z"), to = NOWS.at(-1).getTime();
  for (let i = 0; i < 600; i++) {
    const at = new Date(rand() < 0.2 ? edge + Math.round((rand() - 0.5) * 4000) : from + rand() * (to - from)).toISOString();
    addSpot(HERE.lat + (rand() - 0.5) * 8, HERE.lng + (rand() - 0.5) * 8, pick(["active", "active", "quiet", "removed"]),
      pick([null, 2025, 2026]), at, rand() < 0.2 ? 1 : 0);
  }
  // Spots on each cut the tests use, to the millisecond, and either side.
  const edges = ["2023-12-31T13:00:00.000Z", "2024-12-31T13:00:00.000Z", "2025-12-31T13:00:00.000Z", "2026-12-31T13:00:00.000Z"];
  for (const now of NOWS) for (const rules of RULESETS) { const g = gradeCut(now, rules); edges.push(g.active, g.maybe, g.aggressive, g.warn); }
  const boundary = [];
  for (const cut of new Set(edges))
    for (const ms of [-1, 0, 1]) {
      const at = new Date(Date.parse(cut) + ms).toISOString();
      // In a line north, 78 m apart, so no two are the same distance away.
      boundary.push([addSpot(HERE.lat + 0.001 + boundary.length * 0.0007, HERE.lng, "active", null, at, 0), at]);
    }
  // Reports behind the spots, for the aggressive flag and what people were
  // doing: random ones, and an aggressive one on every cut too.
  const addRow = sqlite.prepare(`INSERT INTO reports (spot_id, lat, lng, at, source, uid, activity, aggressive)
    VALUES (?, 0, 0, ?, 'karoo', ?, ?, ?)`);
  let uid = 0;
  const ids = sqlite.prepare("SELECT id FROM spots").all().map((r) => r.id);
  for (const id of ids)
    for (let k = Math.floor(rand() * 4); k > 0; k--) {
      const at = new Date(Date.parse("2025-06-01T00:00:00Z") + rand() * 2 * 365 * 86_400_000).toISOString();
      addRow.run(id, at, `r-${++uid}`, pick([null, "cycling", "walking", "running", "other"]), rand() < 0.3 ? 1 : 0);
    }
  for (const [id, at] of boundary) addRow.run(id, at, `r-${++uid}`, pick(["cycling", "walking"]), 1);
  const reports = sqlite.prepare("SELECT spot_id, at, activity, aggressive FROM reports").all();
  const doing = new Map();
  for (const r of reports) doing.set(r.spot_id, [...(doing.get(r.spot_id) ?? []), r.activity]);
  const doingOf = (id) => mostlyDoing(doing.get(id) ?? []);

  let same = true, detail = "", runs = 0;
  const fail = (what) => { same = false; detail ||= what; };
  let capBit = false;
  const seen = { a: 0, m: 0, q: 0, ag: 0, notAg: 0, early: 0 };
  // Latest "now" first. Before each, spots dated more than a day after it go:
  // a report can't be dated further ahead, so the query's clock-change
  // offsets stop there.
  for (const now of [...NOWS].reverse()) {
    const ahead = new Date(now.getTime() + 86_400_000).toISOString();
    sqlite.prepare("DELETE FROM spots WHERE last_report > ?").run(ahead);
    const every = await allSpots(db);
    for (const rules of RULESETS) {
      const cut = knownCut(now, rules), g = gradeCut(now, rules, cut), aggr = aggressiveSpots(reports.filter((r) => every.some((s) => s.id === r.spot_id)), g);
      const when = `${now.toISOString()} ${JSON.stringify({ ...rules, alerts: undefined, mergeM: undefined })}`;
      if (g.maybe === cut.since) seen.early++;
      const sorted = (rows) => JSON.stringify(rows.map((r) => JSON.stringify(r)).sort());
      const map = JSON.parse(await mapSpotsJson(db, cut, g, now));
      if (sorted(map) !== sorted(every.filter((s) => isKnown(s, now, rules)).map((s) => forMap(s, g, aggr.has(s.id), doingOf(s.id))))) fail(`map, ${when}`);
      for (const m of map) { seen[m[5]]++; if (m[6]) seen.ag++; else seen.notAg++; }
      const season = inSeason(now, rules);
      const admin = JSON.parse(await adminSpotsJson(db, cut, g, season)).map(([id, lat, lng, name, status, last_report, reports, held, known, live, gr, ag]) =>
        ({ id, lat, lng, name, status, last_report, reports, held, known, live, gr, ag }));
      const byId = new Map(admin.map((s) => [s.id, s]));
      if (admin.length !== every.length || !every.every((s) => byId.get(s.id)?.known === (isKnown(s, now, rules) ? 1 : 0)
        && byId.get(s.id).live === (isLive(s, now, rules) ? 1 : 0))) fail(`admin flags, ${when}`);
      if (!every.every((s) => byId.get(s.id).gr === grade(s, g) && byId.get(s.id).ag === (aggr.has(s.id) ? 1 : 0))) fail(`admin grade, ${when}`);
      if (!admin.every((s, i) => i === 0 || admin[i - 1].last_report >= s.last_report)) fail(`admin order, ${when}`);
      const r5 = (x) => Math.round(x * 1e5) / 1e5;
      if (!every.every((s) => { const a = byId.get(s.id); return a.lat === r5(s.lat) && a.lng === r5(s.lng) && a.name === s.name
        && a.status === s.status && a.last_report === s.last_report.slice(0, 10) && a.reports === s.reports && a.held === s.held; }))
        fail(`admin fields, ${when}`);
      // The route asks the Karoo query only in season.
      if (!season) continue;
      runs++;
      for (const cap of [MAX_SPOTS, 25]) {
        const inBox = every.filter((s) => Math.abs(s.lat - HERE.lat) <= 3 && Math.abs(s.lng - HERE.lng) <= 3);
        const want = liveSpots(inBox, now, rules, HERE, cap).map((s) => forKaroo(s, g, aggr.has(s.id)));
        const got = JSON.parse(await karooSpotsJson(db, HERE, 3, cut, g, now, cap));
        if (sorted(got) !== sorted(want)) fail(`karoo, cap ${cap}, ${when}`);
        const flat = (r) => (r.lat - HERE.lat) ** 2 + ((r.lng - HERE.lng) * Math.cos((HERE.lat * Math.PI) / 180)) ** 2;
        if (!got.every((r, i) => i === 0 || flat(got[i - 1]) <= flat(r) + 1e-9)) fail(`karoo order, cap ${cap}, ${when}`);
        if (cap === 25 && got.length === 25) capBit = true;
      }
    }
  }
  check(`the map, admin and Karoo JSON from the database equal the rules on ${ids.length} mixed spots`, same, detail);
  check("the Karoo cap bites in at least one case", capBit);
  check("the comparison covers every grade, both flags and the early season",
    seen.a && seen.m && seen.q && seen.ag && seen.notAg && seen.early && runs >= 10, JSON.stringify({ ...seen, runs }));
}

console.log("grades");
{
  const R = { ...RULES, warnFor: "maybe" };
  const spot = (last, extra = {}) => ({ id: 1, lat: HERE.lat, lng: HERE.lng, name: null, status: "active",
    quiet_season: null, first_report: last, last_report: last, reports: 1, held: 0, ...extra });
  const oct15 = new Date("2026-10-15T00:00:00Z"), g = gradeCut(oct15, R);
  check("reported 10 days ago: active", grade(spot("2026-10-05T00:00:00Z"), g) === "a");
  check("reported 30 days ago: maybe", grade(spot("2026-09-15T00:00:00Z"), g) === "m");
  check("reported 60 days ago: quiet", grade(spot("2026-08-16T00:00:00Z"), g) === "q");
  check("reported last season, mid-season: quiet, and warns nobody under warn_for maybe",
    grade(spot("2025-10-01T00:00:00Z"), g) === "q" && !isLive(spot("2025-10-01T00:00:00Z"), oct15, R));
  const aug20 = new Date("2026-08-20T00:00:00Z"), early = gradeCut(aug20, R);
  check("early in the season, last season's spot is maybe and warns",
    grade(spot("2025-10-01T00:00:00Z"), early) === "m" && isLive(spot("2025-10-01T00:00:00Z"), aug20, R));
  check("early in the season, a spot too old to keep still does not warn", !isLive(spot("2024-10-01T00:00:00Z"), aug20, R));
  const sep20 = new Date("2026-09-20T00:00:00Z");
  check("the early season ends maybe_days after it starts",
    grade(spot("2025-10-01T00:00:00Z"), gradeCut(new Date("2026-09-11T00:00:00Z"), R)) === "m"
    && grade(spot("2025-10-01T00:00:00Z"), gradeCut(sep20, R)) === "q");
  check("warn_for active warns only active spots",
    isLive(spot("2026-10-05T00:00:00Z"), oct15, { ...R, warnFor: "active" }) && !isLive(spot("2026-09-15T00:00:00Z"), oct15, { ...R, warnFor: "active" }));
  check("warn_for all warns a quiet spot", isLive(spot("2025-10-01T00:00:00Z"), oct15, { ...R, warnFor: "all" }));
  check("the season starts at local midnight on 1 August", seasonStart(oct15, R) === "2026-07-31T14:00:00.000Z");
  check("a season over the new year started last November",
    seasonStart(new Date("2027-01-10T00:00:00Z"), { ...R, seasonMonths: [11, 12, 1] }) === "2026-10-31T13:00:00.000Z");
  check("no season start out of season, or with every month a season month",
    seasonStart(new Date("2026-12-05T00:00:00Z"), R) === null
    && seasonStart(oct15, { ...R, seasonMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }) === null);
  const rep = (spot_id, at, aggressive) => ({ spot_id, at, aggressive });
  const ag = aggressiveSpots([rep(1, "2026-08-05T00:00:00Z", 1), rep(2, "2026-07-20T00:00:00Z", 1), rep(3, "2026-10-01T00:00:00Z", 0)], g);
  check("an aggressive report this season flags the spot; one before the season, or a plain one, does not",
    ag.has(1) && !ag.has(2) && !ag.has(3));
  check("early in the season, last season's aggressive report still flags the spot",
    aggressiveSpots([rep(2, "2025-09-20T00:00:00Z", 1)], early).has(2));
  check("most reporters cycling: c", mostlyDoing(["cycling", "walking", "cycling", null]) === "c");
  check("a tie goes to the first in the alphabet, and none said is null",
    mostlyDoing(["walking", "cycling"]) === "c" && mostlyDoing([null, undefined]) === null);
}

console.log("what the Karoo and the map are sent");
{
  const many = Array.from({ length: MAX_SPOTS + 50 }, (_, i) => ({
    id: i + 1, ...north(i * 200), name: null, status: "active", quiet_season: null,
    first_report: "2026-10-01T00:00:00Z", last_report: "2026-10-01T00:00:00Z", reports: 1,
  }));
  const now = new Date("2026-10-15T00:00:00Z"), g = gradeCut(now, RULES);
  const sent = liveSpots(many, now, RULES, north(10_000));
  check(`capped at ${MAX_SPOTS}`, sent.length === MAX_SPOTS);
  check("nearest first", sent[0].id === 51, `first is ${sent[0].id}`);
  check("no farther spot ahead of a nearer one", sent.every((s, i) => i === 0 ||
    haversineM(north(10_000).lat, HERE.lng, s.lat, s.lng) >= haversineM(north(10_000).lat, HERE.lng, sent[i - 1].lat, sent[i - 1].lng)));
  const bytes = Buffer.byteLength(JSON.stringify({ on: true, sync_min: 30, months: [8, 9, 10, 11],
    spots: sent.map((s) => forKaroo({ ...s, name: "A fairly long spot name, forty chars" }, g, true)) }));
  check("a full answer fits the Karoo relay's 100 KB", bytes < 100_000, `${bytes} bytes`);
  const k = forKaroo({ ...many[0], lat: -35.3012345678, last_report: "2026-11-02T20:00:00Z" }, g, true);
  check("to a Karoo: positions to five places, dates to the local day, the grade, aggressive",
    k.lat === -35.30123 && k.last === "2026-11-03" && k.g === "a" && k.ag === 1);
  const m = forMap({ ...many[0], lat: -35.3012345678, lng: 149.1054321, last_report: "2026-11-02T20:00:00Z", reports: 3 }, g, false, "c");
  check("to the map: positions to four places, the day, the count, held, grade, aggressive, doing",
    m[0] === -35.3012 && m[1] === 149.1054 && m[2] === "2026-11-03" && m[3] === 3 && m[4] === 0 && m[5] === "a" && m[6] === 0
    && m[7] === "c" && m.length === 8);
}

console.log("bad reports");
{
  const ok = tap("tap-aaaaaaa9", HERE, "2026-10-01T22:00:00Z");
  check("a good report passes", validReport(ok));
  check("no position fails", !validReport({ ...ok, lat: NaN }));
  check("latitude past 90 fails", !validReport({ ...ok, lat: 123 }));
  check("a short uid fails", !validReport({ ...ok, uid: "x" }));
  check("a bad time fails", !validReport({ ...ok, at: "yesterday" }));

  const now = new Date("2026-10-02T00:00:00Z");
  check("a stranger's report from two hours ago passes", plausibleReport(ok, now));
  check("Hobart and Darwin are in Australia", inAustralia(-42.88, 147.33) && inAustralia(-12.46, 130.84));
  check("Auckland is not", !inAustralia(-36.85, 174.76));
  check("a report from Auckland is refused", !plausibleReport({ ...ok, lat: -36.85, lng: 174.76 }, now));
  check("a report from next week is refused", !plausibleReport({ ...ok, at: "2026-10-09T00:00:00Z" }, now));
  check("a report a Karoo held for a month passes", plausibleReport({ ...ok, at: "2026-09-02T00:00:00Z" }, now));
  check("a report from last year is refused", !plausibleReport({ ...ok, at: "2025-10-01T00:00:00Z" }, now));
}

console.log("website reports are held, and can be taken back");
{
  const { db, sqlite } = freshDb();
  const now = new Date("2026-10-15T00:00:00Z");
  const web = (uid, pos, at, extra = {}) => ({ install: null, ...pos, at, source: "web", uid, activity: "cycling", ...extra });
  const one = await addReport(db, web("web-aaaaaaa1", HERE, "2026-10-10T01:00:00Z"), RULES.mergeM, { hold: true, cancel: "code-1" });
  check("a website report makes a held spot", one.created && one.spot.held === 1);
  check("a held spot warns no Karoo", !isLive(one.spot, now, RULES));
  check("a held spot is still on the map, flagged", isKnown(one.spot, now, RULES) && forMap(one.spot, gradeCut(now, RULES), false, null)[4] === 1);
  const again = await addReport(db, web("web-aaaaaaa2", north(30), "2026-10-10T05:00:00Z"), RULES.mergeM, { hold: true, cancel: "code-2" });
  check("a second website report the same day does not confirm it", again.spot.held === 1 && again.spot.reports === 2);
  const later = await addReport(db, web("web-aaaaaaa3", north(20), "2026-10-12T05:00:00Z"), RULES.mergeM, { hold: true, cancel: "code-3" });
  check("a website report on a later day confirms it", later.spot.held === 0 && isLive(later.spot, now, RULES));

  const two = await addReport(db, web("web-bbbbbbb1", north(1000), "2026-10-10T01:00:00Z"), RULES.mergeM, { hold: true, cancel: "code-4" });
  const tapped = await addReport(db, tap("tap-bbbbbbb2", north(1040), "2026-10-10T02:00:00Z"), RULES.mergeM);
  check("a tap from a Karoo confirms a held spot", two.spot.held === 1 && tapped.spot.id === two.spot.id && tapped.spot.held === 0);

  const three = await addReport(db, web("web-ccccccc1", north(2000), "2026-10-10T01:00:00Z"), RULES.mergeM, { hold: true, cancel: "code-5" });
  await approveSpot(db, three.spot.id);
  check("the admin can confirm a held spot", (await allSpots(db)).find((s) => s.id === three.spot.id).held === 0);

  const free = await addReport(db, web("web-ddddddd1", north(3000), "2026-10-10T01:00:00Z"), RULES.mergeM, { hold: false, cancel: "code-6" });
  check("with holding switched off a website report is live at once", free.spot.held === 0);
  const karoo = await addReport(db, tap("tap-eeeeeee1", north(4000), "2026-10-10T01:00:00Z"), RULES.mergeM);
  check("a Karoo's own new spot is never held", karoo.spot.held === 0);
  const joined = await addReport(db, web("web-eeeeeee2", north(4020), "2026-10-10T03:00:00Z"), RULES.mergeM, { hold: true, cancel: "code-7" });
  check("a website report joining a live spot does not hold it", joined.spot.held === 0 && joined.spot.reports === 2);

  const soon = new Date(Date.now() + 60_000);
  check("the wrong undo code removes nothing", (await removeReport(db, "web-ddddddd1", { cancel: "nope" }, 600_000, soon)) === "not-found");
  check("an undo after the time allowed is refused", (await removeReport(db, "web-ddddddd1", { cancel: "code-6" }, 600_000, new Date(Date.now() + 3_600_000))) === "too-late");
  check("the right undo code removes the report", (await removeReport(db, "web-ddddddd1", { cancel: "code-6" }, 600_000, soon)) === "removed");
  check("a spot left with no reports is deleted", !(await allSpots(db)).some((s) => s.id === free.spot.id));
  check("a Karoo takes its own tap back with its install id", (await removeReport(db, "tap-eeeeeee1", { install: "install-1" }, 86_400_000, soon)) === "removed");
  const kept = (await allSpots(db)).find((s) => s.id === karoo.spot.id);
  check("the spot keeps its other report, with the count and dates put right", kept && kept.reports === 1 && kept.first_report === "2026-10-10T03:00:00.000Z");
  check("another Karoo's install id removes nothing", (await removeReport(db, "tap-bbbbbbb2", { install: "install-9" }, 86_400_000, soon)) === "not-found");
  check("the undo code is kept with the report", sqlite.prepare("SELECT cancel FROM reports WHERE uid = 'web-aaaaaaa1'").get().cancel === "code-1");
  check("the rule itself: only a Karoo tap or a later day confirms", confirmsHeld(one.spot, tap("x", HERE, "2026-10-10T02:00:00Z")) && !confirmsHeld(one.spot, web("y", HERE, "2026-10-10T09:00:00Z")));
}

console.log("outside sources");
{
  const { db } = freshDb();
  const ma = (uid, pos, at) => ({ install: null, ...pos, at, source: "magpiealert", uid, name: "Test St, Testville" });
  await addReport(db, ma("magpiealert-1", north(0), "2026-09-01T01:00:00Z"), RULES.mergeM);
  await addReport(db, ma("magpiealert-2", north(30), "2026-09-02T01:00:00Z"), RULES.mergeM);
  const alone = await addReport(db, ma("magpiealert-3", north(5000), "2026-09-03T01:00:00Z"), RULES.mergeM);
  const shared = await addReport(db, tap("tap-mixed-1", north(10), "2026-10-05T01:00:00Z"), RULES.mergeM);
  await addReport(db, { ...ma("datavic-1", north(9000), "2026-09-04T01:00:00Z"), source: "datavic" }, RULES.mergeM);
  const counts = await sourceCounts(db);
  const mc = counts.find((c) => c.source === "magpiealert");
  check("each outside source is counted", mc.reports === 3 && mc.spots === 2 && counts.find((c) => c.source === "datavic").reports === 1);
  const removed = await removeSource(db, "magpiealert");
  check("removing a source says how many went", removed.reports === 3 && removed.spots === 1, JSON.stringify(removed));
  const left = await allSpots(db);
  check("a spot only that source reported is deleted", !left.some((s) => s.id === alone.spot.id));
  const mixed = left.find((s) => s.id === shared.spot.id);
  check("a spot a rider also reported stays, with its count and dates put right",
    mixed && mixed.reports === 1 && mixed.first_report === "2026-10-05T01:00:00.000Z" && mixed.last_report === "2026-10-05T01:00:00.000Z");
  check("other sources are left alone", (await sourceCounts(db)).find((c) => c.source === "datavic").reports === 1 && left.length === 2);
  check("a source with nothing left counts zero", (await sourceCounts(db)).find((c) => c.source === "magpiealert").reports === 0);
  const again = await addReport(db, ma("magpiealert-1", north(0), "2026-09-01T01:00:00Z"), RULES.mergeM);
  check("importing again puts a removed report back", again.repeat === false);
}

console.log("limits and settings");
{
  const { db, sqlite } = freshDb();
  const now = new Date("2026-10-02T03:10:00Z");
  const goes = [];
  for (let i = 0; i < 4; i++) goes.push(await withinLimit(db, "r:someone", 3, now));
  check("the fourth go in an hour is refused", goes.join() === "true,true,true,false");
  check("another sender is not held back", await withinLimit(db, "r:someone-else", 3, now));
  check("the next hour starts again", await withinLimit(db, "r:someone", 3, new Date("2026-10-02T04:01:00Z")));
  await withinLimit(db, "r:someone", 3, new Date("2026-10-03T05:00:00Z"));
  const old = sqlite.prepare("SELECT COUNT(*) AS n FROM limits WHERE hour < '2026-10-03'").get().n;
  check("counts older than a day are deleted", old === 0, `${old} rows left`);

  check("defaults hold with nothing saved", (await readSettings(db)).merge_m === DEFAULTS.merge_m);
  await writeSetting(db, "merge_m", "200");
  await writeSetting(db, "merge_m", "220");
  const saved = await readSettings(db);
  check("a saved setting replaces the default", saved.merge_m === "220" && rulesFrom(saved).mergeM === 220);
  check("season months read as numbers", rulesFrom(saved).seasonMonths.join() === "8,9,10,11");
  check("a month 13 is refused", settingProblem("season_months", "8,13") !== null);
  check("a tip link must be https", settingProblem("tip_url", "http://example.com") !== null && settingProblem("tip_url", "https://ko-fi.com/someone") === null);
  check("an unknown setting is refused", settingProblem("nonsense", "1") !== null);
  check("holding website reports is on or off", settingProblem("hold_web_reports", "maybe") !== null && settingProblem("hold_web_reports", "off") === null);
  check("every default passes its own check", Object.entries(DEFAULTS).every(([k, v]) => settingProblem(k, v) === null)
    && settingsProblem(DEFAULTS) === null);
  check("a picked setting must be one of its choices",
    settingProblem("active_days", "10") !== null && settingProblem("warn_for", "some") !== null && settingProblem("maybe_days", "56") === null);
  check("every choice passes its own check", Object.entries(CHOICES).every(([k, vs]) => vs.every((v) => settingProblem(k, v) === null)));
  check("active days must be fewer than maybe days",
    settingsProblem({ ...DEFAULTS, active_days: "28", maybe_days: "28" })?.key === "maybe_days");
  check("the defaults read as rules", (() => { const r = rulesFrom(DEFAULTS); return r.activeDays === 14 && r.maybeDays === 42 && r.warnFor === "maybe"; })());
}

console.log(failures ? `\n${failures} FAILED` : "\nall pass");
process.exit(failures ? 1 : 0);
