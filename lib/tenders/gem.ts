/**
 * Reader for GeM's public bid list (https://bidplus.gem.gov.in/all-bids).
 *
 * There is no official API. This makes the same request the public page makes:
 * no login, no CAPTCHA, and robots.txt allows the path. GeM may only answer
 * Indian IP addresses and drops many connections, so every request is retried.
 */
import https from "node:https";

const HOST = "bidplus.gem.gov.in";
const USER_AGENT = "Mozilla/5.0 (compatible; TenderReader/1.0)";
const PAGE_SIZE = 10;
// GeM resets many new connections; once one works, keep using it.
const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
const MAX_BYTES = 5_000_000;

export interface GemBid {
  id: string;
  bidNumber: string;
  title: string;
  quantity: number | null;
  ministry: string | null;
  department: string | null;
  startDate: Date | null;
  endDate: Date;
  highValue: boolean;
  url: string;
}

interface HttpReply {
  status: number;
  cookies: string[];
  body: string;
}
export type GemRequest = (method: "GET" | "POST", path: string, headers?: Record<string, string>, body?: string) => Promise<HttpReply>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const requestOnce: GemRequest = (method, path, headers = {}, body) =>
  new Promise((resolve, reject) => {
    const req = https.request(
      {
        agent,
        host: HOST,
        path,
        method,
        timeout: 15_000,
        headers: {
          "User-Agent": USER_AGENT,
          ...headers,
          ...(body
            ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) req.destroy(new Error("GeM reply too large"));
          else chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            cookies: (res.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]),
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("GeM timed out")));
    req.on("error", reject);
    req.end(body);
  });

async function withRetries(request: GemRequest, args: Parameters<GemRequest>, pause: number) {
  let last: unknown;
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      const reply = await request(...args);
      if (reply.status < 500) return reply;
      last = new Error(`GeM answered ${reply.status}`);
    } catch (error) {
      last = error;
    }
    await sleep(Math.min(pause * attempt, 4_000));
  }
  throw new Error(`Could not reach GeM: ${last instanceof Error ? last.message : last}`);
}

const first = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);
const text = (value: unknown) => {
  const v = first(value);
  return typeof v === "string" && v.trim() && v.trim() !== "NA" ? v.trim() : null;
};
/**
 * GeM labels its dates "Z" but they are Indian wall-clock times (its own page
 * prints them unconverted), so read them as +05:30.
 */
const istDate = (value: unknown) => {
  const v = text(value);
  if (!v) return null;
  const d = new Date(`${v.replace(/Z$/, "")}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
};

export function parseGemBid(doc: Record<string, unknown>): GemBid | null {
  const id = String(first(doc.b_id) ?? doc.id ?? "");
  const bidNumber = text(doc.b_bid_number);
  const title = text(doc.bd_category_name) ?? text(doc.b_category_name);
  const endDate = istDate(doc.final_end_date_sort);
  if (!/^\d+$/.test(id) || !bidNumber || !title || !endDate) return null;
  const quantity = Number(first(doc.b_total_quantity));
  // Same rule as GeM's own page: type 5 is a direct reverse auction, 2 an auction after a bid.
  const type = Number(first(doc.b_bid_type));
  const path =
    type === 5
      ? "showdirectradocumentPdf"
      : type === 2
        ? Number(first(doc.b_eval_type)) > 0
          ? "list-ra-schedules"
          : "showradocumentPdf"
        : "showbidDocument";
  return {
    id,
    bidNumber: bidNumber.slice(0, 60),
    title: title.slice(0, 1000),
    quantity: Number.isInteger(quantity) && quantity > 0 && quantity < 2_000_000_000 ? quantity : null,
    ministry: text(doc.ba_official_details_minName)?.slice(0, 200) ?? null,
    department: text(doc.ba_official_details_deptName)?.slice(0, 200) ?? null,
    startDate: istDate(doc.final_start_date_sort),
    endDate,
    highValue: first(doc.is_high_value) === true,
    url: `https://${HOST}/${path}/${id}`,
  };
}

/**
 * All open bids matching any keyword, newest first. Stops paging a keyword once
 * a page is entirely older than `since`. Throws if GeM cannot be read at all;
 * `failed` lists keywords that broke part-way, `truncated` those with more bids
 * than maxPages could hold.
 */
export async function fetchGemBids(
  keywords: string[],
  {
    since = null,
    maxPages = 40,
    maxMs = 20 * 60_000,
    request = requestOnce,
    pauseMs = 700,
    onPage = () => undefined,
  }: {
    since?: Date | null;
    maxPages?: number;
    /** Give up on the remaining words after this long. */
    maxMs?: number;
    request?: GemRequest;
    pauseMs?: number;
    /** Called after every page, as a sign of life. */
    onPage?: () => unknown;
  } = {},
): Promise<{ bids: GemBid[]; failed: string[]; truncated: string[] }> {
  const deadline = Date.now() + maxMs;
  const page = await withRetries(request, ["GET", "/all-bids"], pauseMs);
  const token = page.body.match(/csrf_bd_gem_nk'\s*:\s*'([a-f0-9]{16,64})'/)?.[1];
  if (!token) throw new Error("GeM changed its page: the request token was not found.");
  const cookie = page.cookies.join("; ");

  const bids = new Map<string, GemBid>();
  /** Word → the page it broke at. */
  let failed = new Map<string, number>();
  const truncated: string[] = [];
  const read = async (keyword: string, from: number) => {
    let n = from;
    try {
      for (; ; n++) {
        if (Date.now() > deadline) throw new Error("out of time");
        const payload = {
          page: n,
          param: { searchBid: keyword, searchType: "fullText" },
          filter: {
            bidStatusType: "ongoing_bids",
            byType: "all",
            highBidValue: "",
            byEndDate: { from: "", to: "" },
            sort: "Bid-Start-Date-Latest",
          },
        };
        const reply = await withRetries(
          request,
          [
            "POST",
            "/all-bids-data",
            { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" },
            new URLSearchParams({ payload: JSON.stringify(payload), csrf_bd_gem_nk: token }).toString(),
          ],
          pauseMs,
        );
        const json = JSON.parse(reply.body) as {
          code?: number;
          response?: { response?: { numFound?: number; docs?: Record<string, unknown>[] } };
        };
        if (Number(json.code) === 404) break; // GeM's "No data found"
        const docs = json.response?.response?.docs;
        if (!Array.isArray(docs)) throw new Error("GeM sent an unexpected reply.");
        const parsed = docs.map(parseGemBid).filter((b): b is GemBid => b !== null);
        if (docs.length && !parsed.length) throw new Error("GeM changed its bid format.");
        for (const bid of parsed) bids.set(bid.id, bid);
        await onPage();
        const total = json.response?.response?.numFound ?? 0;
        if (docs.length < PAGE_SIZE || n * PAGE_SIZE >= total) break;
        if (since && parsed.every((b) => b.startDate && b.startDate < since)) break;
        if (n >= maxPages) {
          truncated.push(keyword);
          break;
        }
        await sleep(pauseMs);
      }
    } catch (error) {
      console.warn(`[tenders] keyword "${keyword}" stopped:`, error instanceof Error ? error.message : error);
      failed.set(keyword, n);
    }
  };
  for (const keyword of keywords) await read(keyword, 1);
  // GeM has bad minutes: let the words that broke carry on from where they stopped.
  for (let round = 0; round < 3 && failed.size && bids.size && Date.now() < deadline; round++) {
    const again = failed;
    failed = new Map();
    await sleep(pauseMs * 15);
    for (const [keyword, page] of again) await read(keyword, page);
  }
  if (failed.size === keywords.length && !bids.size) throw new Error("Could not read any bids from GeM. Try again later.");
  return { bids: [...bids.values()], failed: [...failed.keys()], truncated };
}
