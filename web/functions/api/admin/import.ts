import { json } from "../../../lib/http.ts";
import { OUTSIDE_SOURCES, addReport, readSettings, rulesFrom } from "../../../lib/store.ts";
import { ACTIVITIES, inAustralia, validReport, type SwoopReport, type SwoopSource } from "../../../lib/swoop-core.ts";

// Bring in outside records a few at a time (tools/import-magpiealert.py sends
// Magpie Alert's). Each record goes through the same door as a rider's tap, so
// it joins a spot by the same rule, and a record sent twice counts once.
// "source" in the body says where they came from; it defaults to datavic. A
// record may say what the person was doing and whether the bird was aggressive.
const MAX_AT_ONCE = 8;

export async function onRequestPost({ request, env }: any): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "not JSON" }, 400);
  }
  const records = Array.isArray(body?.reports) ? body.reports : [];
  if (records.length === 0 || records.length > MAX_AT_ONCE) return json({ error: `send 1 to ${MAX_AT_ONCE} reports` }, 400);
  const source = (body?.source ?? "datavic") as SwoopSource;
  if (!OUTSIDE_SOURCES.includes(source)) return json({ error: `source must be one of ${OUTSIDE_SOURCES.join(", ")}` }, 400);
  const mergeM = rulesFrom(await readSettings(env.DB)).mergeM;
  let added = 0, repeats = 0, refused = 0, spots = 0;
  for (const r of records) {
    const report: SwoopReport = {
      install: null, lat: Number(r?.lat), lng: Number(r?.lng), at: String(r?.at ?? ""),
      source, uid: String(r?.uid ?? ""), name: typeof r?.name === "string" ? r.name : null,
      activity: ACTIVITIES.includes(r?.activity) ? r.activity : null, aggressive: r?.aggressive === true,
    };
    if (!validReport(report) || !inAustralia(report.lat, report.lng)) { refused++; continue; }
    const result = await addReport(env.DB, report, mergeM);
    if (result.repeat) repeats++; else added++;
    if (result.created) spots++;
  }
  return json({ ok: true, added, repeats, refused, new_spots: spots });
}
