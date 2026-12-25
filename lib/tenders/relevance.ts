/**
 * Decide whether a GeM bid is really a furniture purchase.
 *
 * GeM's search matches any single word, so "furniture" also returns tent hire,
 * ICT labs and repair contracts. Bid titles are comma separated item lists
 * ("Executive Table (V4),Revolving Chair (V5),..."), so score by how much of
 * the list is furniture.
 */

export const DEFAULT_TENDER_KEYWORDS = ["furniture", "almirah", "revolving", "desk", "stool"];

const FURNITURE_WORDS: Array<[string, RegExp]> = [
  ["furniture", /\bfurnitures?\b/i],
  ["chair", /\bchairs?\b/i],
  ["table", /\btables?\b/i],
  ["desk", /\b(desks?|workstations?)\b/i],
  ["bench", /\bbench(es)?\b/i],
  ["almirah", /\b(almirahs?|almirahas?|wardrobes?|cupboards?)\b/i],
  ["sofa", /\bsofas?\b/i],
  ["bed", /\b(bunk beds?|hospital beds?|fowler beds?|icu beds?|ward beds?|steel beds?|cots?|bedstead|bed side locker|bedside locker)\b/i],
  ["bookcase", /\b(book ?cases?|book ?shel(f|ves)|book stacks?|library racks?)\b/i],
  ["cabinet", /\b(filing cabinets?|storage cabinets?|cabinets?|pedestals?|lockers?)\b/i],
  ["stool", /\bstools?\b/i],
  ["podium", /\b(podiums?|lecterns?)\b/i],
];

// Looks like furniture by word, is something else.
const NOT_FURNITURE =
  /\b(wheel ?chairs?|chair ?cars?|table ?tennis|tables? ?tops?|table ?(cloths?|ware|spoons?)|time ?tables?|bed ?(sheets?|covers?|pans?)|bench ?(press|vice|marks?|grinder)|work ?bench|help ?desk|service desk|desk ?tops?|electrical cabinets?|panel cabinets?|rack ?mount|server|network cabinets?|x-?ray table|ot table|operation table|surface table|turn ?table|water table|stool (test|sample|container)|dental|ophthalmic chair|recliner ophthalmic|dissection table|camp stool|chair (cover|cushion)s?)\b/i;

// Contracts for a service rather than a purchase of goods.
const SERVICE =
  /\b(services?|repair|maintenance|amc|cmc|manpower|hiring|tent(age| rentals?)?|outsourcing|housekeeping|annual rate contract|design installation)\b/i;
const SUPPLY = /\b(suppl(y|ies|ying)|procure(ment)?|purchase|providing)\b[^,;]{0,60}\bfurnitures?\b/i;

export interface TenderRelevance {
  relevant: boolean;
  /** 0-100, higher = more of the bid is furniture. */
  score: number;
  matched: string[];
}

export function rateTender(title: string): TenderRelevance {
  const items = title
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const matched = new Set<string>();
  let hits = 0;
  for (const item of items) {
    if (NOT_FURNITURE.test(item)) continue;
    const words = FURNITURE_WORDS.filter(([, re]) => re.test(item)).map(([w]) => w);
    if (!words.length) continue;
    hits++;
    words.forEach((w) => matched.add(w));
  }
  if (!hits) return { relevant: false, score: 0, matched: [] };

  const share = hits / items.length;
  const service = SERVICE.test(title);
  if (service) {
    // A service contract counts only when it says it supplies furniture.
    const supplies = SUPPLY.test(title);
    return { relevant: supplies, score: supplies ? 45 : 5, matched: [...matched] };
  }
  const score = Math.min(100, Math.round(share * 70 + Math.min(hits, 6) * 5));
  return { relevant: share >= 0.34 || (hits >= 3 && share >= 0.2), score, matched: [...matched] };
}

/** Words the admin typed: GeM matches single words, so split phrases and keep it short. */
export function normalizeTenderKeywords(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    for (const word of raw.toLowerCase().split(/[^a-z0-9]+/)) {
      if (word.length >= 3 && word.length <= 30 && !out.includes(word)) out.push(word);
    }
  }
  return out.length ? out.slice(0, 8) : [...DEFAULT_TENDER_KEYWORDS];
}
