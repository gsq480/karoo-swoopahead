import { jsonWith } from "../../../lib/http.ts";
import { DEFAULTS, adminSpotsJson, readSettings, rulesFrom, sourceCounts } from "../../../lib/store.ts";
import { inSeason, knownCut } from "../../../lib/swoop-core.ts";

// Everything the admin page shows: every spot (removed ones too, so one can be
// brought back), the newest reports, the settings, and the outside sources.
// Spots carry only what the page reads.
export async function onRequestGet({ env }: any): Promise<Response> {
  const settings = await readSettings(env.DB);
  const rules = rulesFrom(settings);
  const now = new Date();
  const season = inSeason(now, rules);
  const reports = (await env.DB.prepare(
    `SELECT id, spot_id, lat, lng, at, source, activity, substr(install, 1, 6) AS install, created_at
       FROM reports ORDER BY created_at DESC, id DESC LIMIT 200`,
  ).all()).results;
  return jsonWith({ season, settings, defaults: DEFAULTS, reports, sources: await sourceCounts(env.DB) },
    "spots", await adminSpotsJson(env.DB, knownCut(now, rules), season));
}
