import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchGemDocument, hasBidDocument, type GemRequest } from "./gem";
import { cleanSummary, summarizeBidPdf, SUMMARY_SCHEMA } from "./summary";
import { SUMMARY_FACTS } from "./summary-facts";

const url = "https://bidplus.gem.gov.in/showbidDocument/10292878";
const pdf = Buffer.from("%PDF-1.5 bid");
const reply = (status: number, raw: Buffer) => ({ status, cookies: [], body: raw.toString("utf8"), raw });

test("only GeM's own bid PDFs are fetched", () => {
  assert.equal(hasBidDocument(url), true);
  assert.equal(hasBidDocument("https://bidplus.gem.gov.in/showradocumentPdf/12"), true);
  for (const bad of [
    "https://bidplus.gem.gov.in/list-ra-schedules/12",
    "http://bidplus.gem.gov.in/showbidDocument/12",
    "https://bidplus.gem.gov.in.evil.com/showbidDocument/12",
    "https://bidplus.gem.gov.in/showbidDocument/12/../../admin",
    "http://127.0.0.1/showbidDocument/12",
    "not a url",
  ]) {
    assert.equal(hasBidDocument(bad), false, bad);
  }
});

test("a dropped connection is retried until the PDF arrives", async () => {
  let calls = 0;
  const request: GemRequest = async (method, path) => {
    assert.equal(method, "GET");
    assert.equal(path, "/showbidDocument/10292878");
    if (++calls < 3) throw new Error("socket hang up");
    return reply(200, pdf);
  };
  assert.deepEqual(await fetchGemDocument(url, { request, pauseMs: 1 }), pdf);
  assert.equal(calls, 3);
});

test("an error page is not passed on as a PDF", async () => {
  let calls = 0;
  const request: GemRequest = async () => {
    calls++;
    return reply(200, Buffer.from("<html>Session expired</html>"));
  };
  await assert.rejects(fetchGemDocument(url, { request, pauseMs: 1 }), /GeM did not send the PDF/);
  assert.equal(calls, 1);
});

test("gives up when GeM does not answer in time", async () => {
  const request: GemRequest = () => new Promise(() => undefined);
  const started = Date.now();
  await assert.rejects(fetchGemDocument(url, { request, budgetMs: 100, pauseMs: 1 }), /Could not get the bid PDF from GeM/);
  assert.ok(Date.now() - started < 2_000);
});

test("sends the PDF to the AI and tidies the reply", async () => {
  const summary = await summarizeBidPdf(pdf, {
    ask: async (opts) => {
      assert.equal(opts.json, true);
      assert.equal(opts.files?.[0].mimeType, "application/pdf");
      assert.deepEqual(opts.files?.[0].data, pdf);
      return JSON.stringify({
        overview: "  50 school\ndesks for a KV in Patna.  ",
        emd: "Not required",
        turnover: "10 Lakh (3 years)",
        experience: "Not mentioned",
        estimatedValue: "null",
        deliveryTime: 45,
        documents: ["Experience Criteria", "", null, "N/A"],
        conditions: Array.from({ length: 12 }, (_, i) => `Condition ${i}`),
        extra: "ignored",
      });
    },
  });
  assert.equal(summary.overview, "50 school desks for a KV in Patna.");
  assert.equal(summary.emd, "Not required");
  assert.equal(summary.experience, null);
  assert.equal(summary.estimatedValue, null);
  assert.equal(summary.deliveryTime, "45");
  assert.deepEqual(summary.documents, ["Experience Criteria"]);
  assert.equal(summary.conditions.length, 6);
  assert.equal("extra" in summary, false);
  // What is saved reads back unchanged.
  assert.deepEqual(cleanSummary(JSON.parse(JSON.stringify(summary))), summary);
});

test("bare rupee figures are made readable, other wording is kept", () => {
  const summary = cleanSummary({ emd: "20619", estimatedValue: 687315, turnover: "7 Lakh (s)" });
  assert.equal(summary?.emd, "₹20,619");
  assert.equal(summary?.estimatedValue, "₹6,87,315");
  assert.equal(summary?.turnover, "7 Lakh (s)");
  assert.equal(cleanSummary({ emd: "Not required" })?.emd, "Not required");
  assert.equal(cleanSummary(summary)?.emd, "₹20,619");
});

test("an empty or broken reply is an error, not an empty summary", async () => {
  await assert.rejects(summarizeBidPdf(pdf, { ask: async () => "{" }), /could not be read/);
  await assert.rejects(summarizeBidPdf(pdf, { ask: async () => "{\"emd\":null}" }), /found nothing/);
  assert.equal(cleanSummary(null), null);
  assert.equal(cleanSummary([]), null);
});

test("a busy AI is asked once more, other errors are not", async () => {
  let calls = 0;
  const busy = async () => {
    if (++calls === 1) throw new Error("Gemini chat error 503: high demand");
    return "{\"emd\":\"Not required\"}";
  };
  assert.equal((await summarizeBidPdf(pdf, { ask: busy, pauseMs: 1 })).emd, "Not required");
  assert.equal(calls, 2);
  calls = 0;
  const refused = async () => {
    calls++;
    throw new Error("Gemini chat error 429: quota");
  };
  await assert.rejects(summarizeBidPdf(pdf, { ask: refused, pauseMs: 1 }), /429/);
  assert.equal(calls, 1);
});

test("the AI is asked for every fact the page shows", () => {
  for (const [key] of SUMMARY_FACTS) {
    assert.ok(key in SUMMARY_SCHEMA.properties, key);
    assert.ok(SUMMARY_SCHEMA.required.includes(key), key);
  }
});
