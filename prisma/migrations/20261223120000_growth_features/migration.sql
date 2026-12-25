-- CreateEnum
CREATE TYPE "ReviewRequestStatus" AS ENUM ('SENDING', 'SENT', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "TenderStatus" AS ENUM ('NEW', 'INTERESTED', 'APPLIED', 'IGNORED');

-- AlterTable
ALTER TABLE "ProspectSearch" ADD COLUMN     "watchId" INTEGER;

-- AlterTable
ALTER TABLE "Prospect" ADD COLUMN     "contactedAt" TIMESTAMP(3),
ADD COLUMN     "newArrivalAt" TIMESTAMP(3),
ADD COLUMN     "pitch" JSONB,
ADD COLUMN     "pitchAt" TIMESTAMP(3),
ADD COLUMN     "siteText" TEXT;

-- AlterTable
ALTER TABLE "StoreSettings" ADD COLUMN     "reviewRequestDelayHours" INTEGER NOT NULL DEFAULT 24,
ADD COLUMN     "reviewRequestEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "reviewRequestLanguage" TEXT,
ADD COLUMN     "reviewRequestLastError" TEXT,
ADD COLUMN     "reviewRequestSince" TIMESTAMP(3),
ADD COLUMN     "reviewRequestTemplate" TEXT;

-- CreateTable
CREATE TABLE "ReviewRequest" (
    "id" SERIAL NOT NULL,
    "token" TEXT NOT NULL,
    "orderKey" TEXT NOT NULL,
    "contactId" INTEGER NOT NULL,
    "customerName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "itemName" TEXT NOT NULL,
    "status" "ReviewRequestStatus" NOT NULL DEFAULT 'SENDING',
    "error" TEXT,
    "sentAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),
    "clickedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProspectWatch" (
    "id" SERIAL NOT NULL,
    "category" "ProspectCategory" NOT NULL,
    "keyword" TEXT NOT NULL DEFAULT '',
    "city" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "baselineAt" TIMESTAMP(3),
    "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProspectWatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Tender" (
    "id" SERIAL NOT NULL,
    "externalId" TEXT NOT NULL,
    "bidNumber" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "quantity" INTEGER,
    "ministry" TEXT,
    "department" TEXT,
    "startDate" TIMESTAMP(3),
    "endDate" TIMESTAMP(3) NOT NULL,
    "url" TEXT NOT NULL,
    "highValue" BOOLEAN NOT NULL DEFAULT false,
    "score" INTEGER NOT NULL DEFAULT 0,
    "matched" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "TenderStatus" NOT NULL DEFAULT 'NEW',
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Tender_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TenderRadarState" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "keywords" JSONB NOT NULL DEFAULT '[]',
    "runningSince" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastFullAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenderRadarState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReviewRequest_token_key" ON "ReviewRequest"("token");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewRequest_orderKey_key" ON "ReviewRequest"("orderKey");

-- CreateIndex
CREATE INDEX "ReviewRequest_contactId_createdAt_idx" ON "ReviewRequest"("contactId", "createdAt");

-- CreateIndex
CREATE INDEX "ReviewRequest_status_idx" ON "ReviewRequest"("status");

-- CreateIndex
CREATE INDEX "ProspectWatch_active_nextRunAt_idx" ON "ProspectWatch"("active", "nextRunAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProspectWatch_category_keyword_city_key" ON "ProspectWatch"("category", "keyword", "city");

-- CreateIndex
CREATE UNIQUE INDEX "Tender_externalId_key" ON "Tender"("externalId");

-- CreateIndex
CREATE INDEX "Tender_status_endDate_idx" ON "Tender"("status", "endDate");

-- CreateIndex
CREATE INDEX "Tender_score_idx" ON "Tender"("score");

-- CreateIndex
CREATE INDEX "ProspectSearch_watchId_idx" ON "ProspectSearch"("watchId");

-- CreateIndex
CREATE INDEX "Prospect_newArrivalAt_idx" ON "Prospect"("newArrivalAt");

-- AddForeignKey
ALTER TABLE "ReviewRequest" ADD CONSTRAINT "ReviewRequest_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProspectSearch" ADD CONSTRAINT "ProspectSearch_watchId_fkey" FOREIGN KEY ("watchId") REFERENCES "ProspectWatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

