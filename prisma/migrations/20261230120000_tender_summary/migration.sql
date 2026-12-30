-- AI summary of a bid's PDF, kept so each document is read only once.
ALTER TABLE "Tender" ADD COLUMN "summary" JSONB;
ALTER TABLE "Tender" ADD COLUMN "summaryAt" TIMESTAMP(3);
