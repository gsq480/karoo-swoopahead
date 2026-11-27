import { json } from "../../../lib/http.ts";
import { OUTSIDE_SOURCES, removeSource } from "../../../lib/store.ts";
import type { SwoopSource } from "../../../lib/swoop-core.ts";

// Take out every report from one outside source, such as Magpie Alert's.
// Body: { "source": "magpiealert", "action": "remove" }.
export async function onRequestPost({ request, env }: any): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "not JSON" }, 400);
  }
  const source = String(body?.source ?? "") as SwoopSource;
  if (!OUTSIDE_SOURCES.includes(source)) return json({ error: `source must be one of ${OUTSIDE_SOURCES.join(", ")}` }, 400);
  if (body?.action !== "remove") return json({ error: "no such action" }, 400);
  return json({ ok: true, source, removed: await removeSource(env.DB, source) });
}
