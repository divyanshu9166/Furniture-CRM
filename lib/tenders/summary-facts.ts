/** What a bid summary holds. Kept apart from the reader so the page can use it. */

/** Single-value facts, in the order the page lists them: key, label, what the AI is asked for. */
export const SUMMARY_FACTS = [
  ["emd", "EMD (deposit to bid)", "EMD amount, or \"Not required\" if the document says so"],
  ["turnover", "Turnover needed", "Minimum average annual turnover asked of the bidder, with the number of years. Add the OEM turnover if one is asked"],
  ["experience", "Experience needed", "Years of past experience required"],
  ["pastPerformance", "Past supply needed", "Past performance required, as a percentage of the bid quantity"],
  ["exemptions", "MSE / startup relief", "Relief from turnover, experience or EMD, stated for MSEs and startups separately, for example 'MSE: No, Startup: Yes'"],
  ["whoCanBid", "Who can bid", "Any limit on who may bid, such as only Class 1 or Class 2 local (Make in India) suppliers, or only MSEs"],
  ["preference", "Price preference", "MSE and Make in India purchase preference, with the price margin"],
  ["performanceSecurity", "Performance security", "ePBG percentage and duration, or \"Not required\""],
  ["deliveryTo", "Deliver to", "Consignee towns and states. No person names"],
  ["deliveryTime", "Delivery time", "Days allowed for delivery"],
  ["estimatedValue", "Estimated value", "Estimated bid value"],
  ["reverseAuction", "Reverse auction", "Whether the bid can go to reverse auction"],
] as const;

export type FactKey = (typeof SUMMARY_FACTS)[number][0];

/** Shown even when the document is silent, because they decide whether to bid. */
export const KEY_FACTS: readonly FactKey[] = ["emd", "turnover", "experience"];

export type TenderSummary = Record<FactKey, string | null> & {
  overview: string | null;
  documents: string[];
  conditions: string[];
};
