import { jsonWith } from "../../lib/http.ts";
import { mapSpotsJson, readSettings, rulesFrom } from "../../lib/store.ts";
import { gradeCut, inSeason, knownCut } from "../../lib/swoop-core.ts";

// Everything the website's map needs. Spots are shown all year, whether or not
// it is the season: position to about 10 m, the day of the last report, the
// number of reports, the grade, whether the bird is aggressive and what most
// reporters were doing. Nothing about who reported.
export async function onRequestGet({ env }: any): Promise<Response> {
  const settings = await readSettings(env.DB);
  const rules = rulesFrom(settings);
  const now = new Date();
  const cut = knownCut(now, rules);
  return jsonWith({
    season: inSeason(now, rules),
    months: rules.seasonMonths,
    active_days: rules.activeDays,
    maybe_days: rules.maybeDays,
    warn_for: rules.warnFor,
    tip_url: settings.tip_url || null,
    human_check_key: env.TURNSTILE_SITE_KEY ?? null,
  }, "spots", await mapSpotsJson(env.DB, cut, gradeCut(now, rules, cut), now), 200, { "Cache-Control": "public, max-age=120" });
}
