import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchGemBids, parseGemBid, type GemRequest } from "./gem";
import { normalizeTenderKeywords, rateTender } from "./relevance";

test("keeps real furniture bids (titles seen on GeM)", () => {
  for (const title of [
    "Whiteboard,Whiteboard duster,Whiteboard Stand,Student Desk,Student Bench,Teacher Table,Teacher Chair",
    "Steel Almirah / Cabinets (V4)",
    "Executive Table (V4),Sofa (V3),Revolving Chair (V5),Modular Table / Meeting Table / Centre Table (V2)",
    "BLANKET,BED SHEET,STOOL,REVOLVING CHAIR,STRETCHER TROLLEY,Clinical Storage Cabinet (V2)",
    "Procurement of Library Book Stacks",
    "Table2STR,ChairFB,Table,revolivng chair,MDF table,Mesh Revolving Chair",
    "Facility Management Services - LumpSum Based - TENDER FOR PROCURE AND SUPPLY OF VARIOUS FURNITURES TO SCHOOLS",
  ]) {
    assert.equal(rateTender(title).relevant, true, title);
  }
});

test("drops look-alikes and service contracts (titles seen on GeM)", () => {
  for (const title of [
    "Tentage Service Lumpsum Based - Panchayat General Election 2026-27; Tent Rentals, Lighting, Furniture",
    "Design Installation and Maintenance of Educational Lab/Centre - ICT Lab; Supply and Installation of Hardware, Teacher Training, Furniture",
    "Custom Bid for Services - AMC for maintenance of Godrej Furnitures at NML HQ Ranchi",
    "Manpower Outsourcing Services - Minimum wage - Highly-Skilled; Diploma; Others",
    "F7 Flight Controller and 55A 4 in 1 ESC Stack,F4 Flight Controller",
    "shoes school pvc boys  girls",
    "Table Tennis Table,Carrom Board",
    "Bed Sheet,Pillow Cover,Mattress",
    "Wheel Chair,Walker",
    "Desktop Computer,UPS",
    "Dental chair with unit, Compressor, Stool & Accessories",
    "Face Masks,Gloves,Dust plate,Stool,Broom,Fire Extinguisher,Curtain Blinds,Drawer Filing Cabinet,Mop,Phenyl,Bucket,Mug,Duster,Soap,Bulb,Office Chair",
    "Shredding Machine,Complaint Register,Car Diary,KM run card,Complaint slip,Visitor Table Diary,Pen,Pencil,File",
  ]) {
    assert.equal(rateTender(title).relevant, false, title);
  }
});

test("a pure furniture bid scores above a mixed one", () => {
  const pure = rateTender("Executive Table (V4),Revolving Chair (V5),Steel Almirah / Cabinets (V4)").score;
  const mixed = rateTender("UPS with Battery,Ceiling Fan,Office Chair,Office Table,Steel Almirah,Refrigerator,Air Conditioner,Printer").score;
  assert.ok(pure > mixed, `${pure} > ${mixed}`);
});

test("search words are single, short and never empty", () => {
  assert.deepEqual(normalizeTenderKeywords(["School Desk", "desk", "x"]), ["school", "desk"]);
  assert.ok(normalizeTenderKeywords([]).includes("furniture"));
  assert.equal(normalizeTenderKeywords(Array.from({ length: 30 }, (_, i) => `word${i}`)).length, 8);
});

const doc = (id: number, start = "2026-12-23T10:00:00Z") => ({
  id: String(id),
  b_id: [id],
  b_bid_number: [`GEM/2026/B/${id}`],
  b_category_name: ["Office Chair"],
  b_total_quantity: [12],
  b_bid_type: [1],
  final_start_date_sort: [start],
  final_end_date_sort: ["2027-01-05T18:00:00Z"],
  ba_official_details_minName: ["Ministry of Power"],
  ba_official_details_deptName: ["NA"],
  is_high_value: [true],
});

test("reads a bid; GeM's 'Z' times are Indian time", () => {
  const bid = parseGemBid(doc(10292878));
  assert.equal(bid?.endDate.toISOString(), "2027-01-05T12:30:00.000Z");
  assert.equal(bid?.url, "https://bidplus.gem.gov.in/showbidDocument/10292878");
  assert.equal(bid?.department, null);
  assert.equal(bid?.quantity, 12);
  assert.equal(parseGemBid({ b_id: ["../x"], b_bid_number: ["a"] }), null);
});

function fakeGem(pages: Record<string, unknown[][]>, dropEvery = 0): { request: GemRequest; calls: string[] } {
  const calls: string[] = [];
  let n = 0;
  return {
    calls,
    request: async (method, _path, _headers, body) => {
      if (dropEvery && ++n % dropEvery === 0) throw new Error("socket hang up");
      if (method === "GET") {
        return { status: 200, cookies: ["a=1"], body: `{'payload': x, 'csrf_bd_gem_nk': '${"ab".repeat(16)}'}` };
      }
      const payload = JSON.parse(new URLSearchParams(body).get("payload")!);
      calls.push(`${payload.param.searchBid}:${payload.page}`);
      const list = pages[payload.param.searchBid] ?? [];
      const docs = list[payload.page - 1];
      const reply = docs
        ? { code: 200, response: { response: { numFound: list.flat().length, docs } } }
        : { code: 404, message: "No data found" };
      return { status: 200, cookies: [], body: JSON.stringify(reply) };
    },
  };
}
const ten = (from: number, start?: string) => Array.from({ length: 10 }, (_, i) => doc(from + i, start));

test("pages through results, merges words and survives dropped connections", async () => {
  const gem = fakeGem({ furniture: [ten(1), ten(11), [doc(21)]], desk: [[doc(5), doc(99)]] }, 3);
  const { bids, failed } = await fetchGemBids(["furniture", "desk", "none"], { request: gem.request, pauseMs: 0 });
  assert.equal(bids.length, 22);
  assert.deepEqual(failed, []);
  assert.deepEqual(gem.calls, ["furniture:1", "furniture:2", "furniture:3", "desk:1", "none:1"]);
});

test("a word that breaks half-way carries on from that page", async () => {
  const gem = fakeGem({ furniture: [ten(1), ten(11), [doc(21)]] });
  let page2 = 0;
  const request: GemRequest = async (method, path, headers, body) => {
    const page = body ? JSON.parse(new URLSearchParams(body).get("payload")!).page : 0;
    if (page === 2 && ++page2 <= 10) throw new Error("socket hang up");
    return gem.request(method, path, headers, body);
  };
  const { bids, failed } = await fetchGemBids(["furniture"], { request, pauseMs: 0 });
  assert.equal(bids.length, 21);
  assert.deepEqual(failed, []);
  assert.deepEqual(gem.calls, ["furniture:1", "furniture:2", "furniture:3"]);
});

test("stops at bids older than the last check", async () => {
  const gem = fakeGem({ furniture: [ten(1), ten(11, "2026-12-01T10:00:00Z"), ten(21, "2026-11-01T10:00:00Z")] });
  await fetchGemBids(["furniture"], { request: gem.request, pauseMs: 0, since: new Date("2026-12-20") });
  assert.deepEqual(gem.calls, ["furniture:1", "furniture:2"]);
});

test("says when a word has more bids than it read, and stops at the time limit", async () => {
  const gem = fakeGem({ furniture: [ten(1), ten(11), ten(21)] });
  const cutOff = await fetchGemBids(["furniture"], { request: gem.request, pauseMs: 0, maxPages: 2 });
  assert.deepEqual([cutOff.bids.length, cutOff.truncated, cutOff.failed], [20, ["furniture"], []]);
  const exact = await fetchGemBids(["furniture"], { request: gem.request, pauseMs: 0, maxPages: 3 });
  assert.deepEqual(exact.truncated, []);

  let pages = 0;
  const slow = fakeGem({ furniture: [ten(1), ten(11), ten(21)], desk: [[doc(99)]] });
  const late = await fetchGemBids(["furniture", "desk"], {
    request: slow.request,
    pauseMs: 0,
    maxMs: 60,
    onPage: () => (++pages === 1 ? new Promise((r) => setTimeout(r, 90)) : undefined),
  });
  assert.equal(late.bids.length, 10);
  assert.deepEqual(late.failed, ["furniture", "desk"]);
});

test("reports an unreadable GeM instead of pretending there is nothing", async () => {
  const down: GemRequest = async () => {
    throw new Error("ECONNRESET");
  };
  await assert.rejects(fetchGemBids(["furniture"], { request: down, pauseMs: 0 }), /Could not reach GeM/);
  const changed: GemRequest = async () => ({ status: 200, cookies: [], body: "<html>new site</html>" });
  await assert.rejects(fetchGemBids(["furniture"], { request: changed, pauseMs: 0 }), /changed its page/);
});
