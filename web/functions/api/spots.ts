import { jsonWith } from "../../lib/http.ts";
import { karooSpotsJson, readSettings, rulesFrom } from "../../lib/store.ts";
import { gradeCut, inSeason, knownCut } from "../../lib/swoop-core.ts";

// What a Karoo asks for: the live spots nearest it, each with its grade (g: a
// for active, m for maybe) and ag 1 for an aggressive bird, and the values it
// would otherwise have to hard-code. Which grades are sent is the warn_for
// setting. The Karoo sends its position rounded to a tenth
// of a degree (about 10 km), which is all the sort needs.
const BOX_DEG = 3; // about 330 km each way

export async function onRequestGet({ request, env }: any): Promise<Response> {
  const q = new URL(request.url).searchParams;
  const lat = Number(q.get("lat"));
  const lng = Number(q.get("lng"));
  const here = q.has("lat") && q.has("lng") && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined;
  const settings = await readSettings(env.DB);
  const rules = rulesFrom(settings);
  const now = new Date();
  // Out of season nothing is live, so there is nothing to read.
  const on = inSeason(now, rules);
  const cut = knownCut(now, rules);
  const spots = here && on ? await karooSpotsJson(env.DB, here, BOX_DEG, cut, gradeCut(now, rules, cut), now) : "[]";
  return jsonWith({ on, sync_min: Number(settings.sync_min), months: rules.seasonMonths }, "spots", spots);
}
