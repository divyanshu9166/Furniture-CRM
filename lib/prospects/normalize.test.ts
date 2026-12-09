import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildMapsQuery,
  choosePhones,
  cleanEmails,
  parseAddress,
  parseIndianPhone,
  scoreProspect,
} from "./normalize";

test("classifies Indian numbers as written on Google Maps", () => {
  // Real formats seen on Maps / school websites.
  assert.deepEqual(parseIndianPhone("095491 11186"), { digits: "9549111186", type: "MOBILE", whatsapp: "919549111186" });
  assert.equal(parseIndianPhone("0141 278 5484")?.type, "LANDLINE");
  assert.equal(parseIndianPhone("+91-141-2785484")?.type, "LANDLINE");
  assert.equal(parseIndianPhone("+91 141 2568477")?.digits, "1412568477");
  assert.equal(parseIndianPhone("01416 660901")?.type, "LANDLINE");
  assert.equal(parseIndianPhone("9549111185")?.type, "MOBILE");
  assert.equal(parseIndianPhone("+917849908071")?.type, "MOBILE");
  // Ahmedabad / Bengaluru STD codes start with 7 / 8: grouping says landline.
  assert.equal(parseIndianPhone("079 2658 1234")?.type, "LANDLINE");
  assert.equal(parseIndianPhone("080-23456789")?.type, "LANDLINE");
  // A mobile that happens to start with 91 is not a country code.
  assert.deepEqual(parseIndianPhone("91234 56789"), { digits: "9123456789", type: "MOBILE", whatsapp: "919123456789" });
  assert.equal(parseIndianPhone("1800 180 1234")?.type, "LANDLINE");
  assert.equal(parseIndianPhone("12345"), null);
  assert.equal(parseIndianPhone(""), null);
});

test("prefers a mobile as the primary number and dedupes", () => {
  const out = choosePhones(["0141 278 5484", "+91-141-2785484", "98286 34545", "9828634545"]);
  assert.equal(out.phone, "9828634545");
  assert.equal(out.phoneType, "MOBILE");
  assert.deepEqual(out.altPhones, ["1412785484"]);
  assert.deepEqual(choosePhones([null, undefined]), { phone: null, phoneType: "UNKNOWN", altPhones: [] });
  // The Maps number stays primary even when the website lists a mobile.
  const maps = choosePhones(["0141 278 5484"], ["98286 34545"]);
  assert.equal(maps.phone, "1412785484");
  assert.deepEqual(maps.altPhones, ["9828634545"]);
  // Website-only numbers are used when Maps had none.
  assert.equal(choosePhones([null], ["98286 34545"]).phone, "9828634545");
});

test("never guesses WhatsApp for an unspaced 0-prefixed number", () => {
  // Ahmedabad (STD 79) landline from a website tel: link.
  assert.equal(parseIndianPhone("07926581235")?.type, "UNKNOWN");
  assert.equal(parseIndianPhone("07926581235")?.whatsapp, null);
  assert.equal(parseIndianPhone("(079) 26581235")?.type, "LANDLINE");
  assert.equal(parseIndianPhone("098290 12345")?.type, "MOBILE");
});

test("cleans and dedupes emails", () => {
  assert.deepEqual(
    cleanEmails(["Info@School.in", "mailto:info@school.in", "logo@2x.png", "a@example.com", "noreply@x.com", "bad"]),
    ["info@school.in"],
  );
});

test("parses city, state and pincode from a Maps address", () => {
  const a = parseAddress(
    "Shipra Path, Shanthi Nagar, Mansarovar, Jaipur, Jaipur Nagar Nigam Area, Rajasthan 302020",
    "Jaipur",
  );
  assert.equal(a.pincode, "302020");
  assert.equal(a.state, "Rajasthan");
  assert.equal(a.city, "Jaipur");
  assert.equal(parseAddress("Andheri East, Mumbai, Mumbai Suburban, Maharashtra 400069", "Bombay").city, "Mumbai");
  const b = parseAddress("MG Road, Bengaluru, Karnataka 560001", "Bangalore");
  assert.equal(b.city, "Bengaluru");
  assert.equal(parseAddress(null, "Pune").city, "Pune");
});

test("scores big reachable institutions above small ones", () => {
  const big = scoreProspect({
    name: "Delhi Public School International",
    mapsCategory: "CBSE School",
    rating: 4.6,
    reviewCount: 1200,
    website: "https://dps.in",
    emails: ["info@dps.in"],
    phoneType: "MOBILE",
  });
  const small = scoreProspect({ name: "Sharma Coaching Classes", reviewCount: 4, phoneType: "LANDLINE" });
  assert.ok(big >= 80, `big=${big}`);
  assert.ok(small < 20, `small=${small}`);
  assert.ok(big <= 100 && small >= 0);
});

test("builds the Maps search text", () => {
  assert.equal(buildMapsQuery("SCHOOL", "", " Jaipur "), "schools in Jaipur");
  assert.equal(buildMapsQuery("SCHOOL", "CBSE school", "Jaipur"), "CBSE school in Jaipur");
  assert.equal(buildMapsQuery("CUSTOM", "nursing college", "Indore"), "nursing college in Indore");
});
