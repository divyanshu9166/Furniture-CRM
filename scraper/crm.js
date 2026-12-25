// Posts scrape results back to the CRM (POST /api/prospects/ingest).
const CRM_API_URL = (process.env.CRM_API_URL || "http://localhost:3000").replace(/\/+$/, "");
const CRM_API_SECRET = process.env.CRM_API_SECRET || "";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function assertCrmConfig() {
  if (!CRM_API_SECRET) throw new Error("CRM_API_SECRET is not set: the scraper cannot report results to the CRM.");
}

/** Returns the CRM's JSON reply ({ ok, cancelled, ... }). Retries transient failures. */
export function postIngest(body) {
  return post("/api/prospects/ingest", body);
}

/** Which of these place keys the CRM already has. */
export async function fetchKnownKeys(keys) {
  if (!keys.length) return new Set();
  const res = await post("/api/prospects/ingest/known", { keys });
  return new Set(Array.isArray(res.known) ? res.known : []);
}

async function post(path, body) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const res = await fetch(`${CRM_API_URL}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-secret": CRM_API_SECRET },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json;
      // 4xx other than 429 will not get better by retrying.
      if (res.status < 500 && res.status !== 429) throw Object.assign(new Error(`CRM rejected ingest: ${res.status} ${json.error || ""}`), { fatal: true, ingest: true });
      lastError = new Error(`CRM ingest ${res.status}`);
    } catch (error) {
      if (error.fatal) throw error;
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
    await sleep(attempt * 3000);
  }
  throw Object.assign(lastError ?? new Error("CRM ingest failed"), { ingest: true });
}
