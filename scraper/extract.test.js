import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeCfEmail,
  emailsFromText,
  extractFromHtml,
  isBlockedPage,
  parseRating,
  phonesFromText,
  placeKeyFromUrl,
  stripLabel,
} from "./extract.js";
import { crawlWebsite, isSafePublicUrl, unwrapGoogleRedirect } from "./website.js";

test("unwraps Google redirect links and refuses internal sites", async () => {
  assert.equal(
    unwrapGoogleRedirect("https://www.google.com/url?q=https://dps.edu.in/&sa=U"),
    "https://dps.edu.in/",
  );
  assert.equal(unwrapGoogleRedirect("school.in"), "https://school.in/");
  assert.deepEqual(await crawlWebsite("http://127.0.0.1:3000/"), { emails: [], phones: [], text: "" });
});

function cfEncode(email, key = 0x42) {
  return key.toString(16).padStart(2, "0") + [...email].map((c) => (c.charCodeAt(0) ^ key).toString(16).padStart(2, "0")).join("");
}

test("decodes Cloudflare protected emails", () => {
  assert.equal(decodeCfEmail(cfEncode("principal@dps.edu.in")), "principal@dps.edu.in");
  assert.equal(decodeCfEmail("zz"), null);
});

test("finds plain and obfuscated emails, drops junk", () => {
  const text = "Mail info@stxavier.org or admissions [at] stxavier [dot] org. Logo logo@2x.png, test@example.com";
  assert.deepEqual(emailsFromText(text).sort(), ["admissions@stxavier.org", "info@stxavier.org"]);
  assert.deepEqual(emailsFromText("Visit us at school.edu.in for admissions"), []);
  assert.deepEqual(emailsFromText("head (at) gmail (dot) com"), ["head@gmail.com"]);
});

test("finds Indian mobiles and landlines but not pincodes", () => {
  const found = phonesFromText("Call 098290 12345 or 0141-2345678. PIN 302017. Year 2024.");
  assert.deepEqual(found, ["098290 12345", "0141-2345678"]);
});

test("extracts from html: mailto, tel, wa.me, cfemail and contact links", () => {
  const html = `<html><body>
    <a href="mailto:office@school.in?subject=Hi">Mail</a>
    <a href="tel:+919829012345">Call</a>
    <a href="https://wa.me/9876543210">WhatsApp</a>
    <span class="__cf_email__" data-cfemail="${cfEncode("head@school.in")}">[email protected]</span>
    <a href="/contact-us">Contact Us</a>
    <a href="https://other.com/contact">Partner contact</a>
    <a href="/gallery">Gallery</a>
    <script>var x = "hidden@track.io";</script>
  </body></html>`;
  const out = extractFromHtml(html, "https://www.school.in/");
  assert.deepEqual(out.emails.sort(), ["head@school.in", "office@school.in"]);
  assert.ok(out.phones.includes("+919829012345"));
  assert.ok(out.phones.includes("+919876543210"));
  assert.deepEqual(out.contactLinks, ["https://www.school.in/contact-us"]);
});

test("decodes url-encoded mailto links", () => {
  const html = `<a href="mailto:%20info@ccws.org">Mail</a><a href="mailto:a@x.in,%20b@x.in">Both</a>`;
  assert.deepEqual(extractFromHtml(html, "https://ccws.org/").emails.sort(), ["a@x.in", "b@x.in", "info@ccws.org"]);
});

test("site text skips menus but keeps what the school says", () => {
  const story = "Our new hostel block for 200 students opens in April. ".repeat(5);
  const html = `<html><head><title>ABC School</title><meta name="description" content="CBSE school"></head>
    <body><nav><li>Circulars and notices menu</li></nav><h2>Welcome to ABC School</h2><p>${story}</p>
    <footer><p>Mail us at info@abc.in for more</p></footer></body></html>`;
  const out = extractFromHtml(html, "https://abc.in/");
  assert.match(out.text, /^ABC School\. CBSE school\. Welcome to ABC School\. Our new hostel block/);
  assert.doesNotMatch(out.text, /Circulars/);
  assert.deepEqual(out.emails, ["info@abc.in"]);
});

test("does not glue emails to the next element's text", () => {
  const html = `<div><p>E-mail</p><p>warren@gmail.com</p><p>Grievance</p><p>India</p></div>`;
  assert.deepEqual(extractFromHtml(html, "https://warren.net/").emails, ["warren@gmail.com"]);
});

test("parses Maps rating blocks", () => {
  assert.deepEqual(parseRating("4.6(1,234)"), { rating: 4.6, reviewCount: 1234 });
  assert.deepEqual(parseRating("4.2 stars 87 reviews"), { rating: 4.2, reviewCount: 87 });
  assert.deepEqual(parseRating(""), { rating: null, reviewCount: null });
});

test("derives stable place keys from Maps URLs", () => {
  const url =
    "https://www.google.com/maps/place/Delhi+Public+School/data=!4m7!3m6!1s0x396db5f1a1b2c3d4:0x1a2b3c4d5e6f7a8b!8m2!3d26.9!4d75.7!16s%2Fg%2F11";
  assert.equal(placeKeyFromUrl(url), "0x396db5f1a1b2c3d4:0x1a2b3c4d5e6f7a8b");
  assert.equal(placeKeyFromUrl("https://maps.google.com/?cid=123456789"), "cid:123456789");
  assert.equal(placeKeyFromUrl("https://example.com"), null);
});

test("strips Maps labels and icon glyphs", () => {
  assert.equal(stripLabel("Address: 12, MI Road, Jaipur"), "12, MI Road, Jaipur");
  assert.equal(stripLabel(`${String.fromCharCode(0xe0b0)}\n0141 234 5678`), "0141 234 5678");
  assert.equal(stripLabel("Phone: 098290 12345 "), "098290 12345");
});

test("detects Google's unusual-traffic page", () => {
  assert.equal(isBlockedPage("https://www.google.com/sorry/index?continue=x", ""), true);
  assert.equal(isBlockedPage("https://www.google.com/maps", "Our systems have detected unusual traffic"), true);
  assert.equal(isBlockedPage("https://www.google.com/maps", "Schools in Jaipur"), false);
});

test("refuses internal and non-http URLs", async () => {
  assert.equal(await isSafePublicUrl("http://localhost:3000"), false);
  assert.equal(await isSafePublicUrl("http://127.0.0.1/admin"), false);
  assert.equal(await isSafePublicUrl("http://192.168.1.10"), false);
  assert.equal(await isSafePublicUrl("http://redis:6379"), false);
  assert.equal(await isSafePublicUrl("ftp://example.com"), false);
  assert.equal(await isSafePublicUrl("http://169.254.169.254/latest/meta-data"), false);
});
