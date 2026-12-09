-- CreateEnum
CREATE TYPE "ProspectCategory" AS ENUM ('SCHOOL', 'COLLEGE', 'HOSPITAL', 'CUSTOM');

-- CreateEnum
CREATE TYPE "ProspectSearchStatus" AS ENUM ('QUEUED', 'RUNNING', 'DONE', 'FAILED', 'BLOCKED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ProspectStatus" AS ENUM ('NEW', 'SHORTLISTED', 'REJECTED', 'CONVERTED');

-- CreateEnum
CREATE TYPE "ProspectPhoneType" AS ENUM ('MOBILE', 'LANDLINE', 'UNKNOWN');

-- AlterTable
ALTER TABLE "StoreSettings" ADD COLUMN     "googlePlaceId" TEXT,
ADD COLUMN     "googleReviewUrl" TEXT,
ADD COLUMN     "reviewContext" TEXT,
ADD COLUMN     "reviewHighlights" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "reviewProducts" JSONB NOT NULL DEFAULT '[]';

-- CreateTable
CREATE TABLE "ReviewQr" (
    "id" SERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "staffId" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "scans" INTEGER NOT NULL DEFAULT 0,
    "drafts" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewQr_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProspectSearch" (
    "id" SERIAL NOT NULL,
    "category" "ProspectCategory" NOT NULL,
    "keyword" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "maxResults" INTEGER NOT NULL DEFAULT 40,
    "status" "ProspectSearchStatus" NOT NULL DEFAULT 'QUEUED',
    "foundCount" INTEGER NOT NULL DEFAULT 0,
    "newCount" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdById" INTEGER,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProspectSearch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Prospect" (
    "id" SERIAL NOT NULL,
    "placeKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" "ProspectCategory" NOT NULL,
    "mapsCategory" TEXT,
    "phone" TEXT,
    "phoneType" "ProspectPhoneType" NOT NULL DEFAULT 'UNKNOWN',
    "altPhones" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "emails" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "website" TEXT,
    "address" TEXT,
    "city" TEXT,
    "state" TEXT,
    "pincode" TEXT,
    "rating" DOUBLE PRECISION,
    "reviewCount" INTEGER,
    "mapsUrl" TEXT,
    "score" INTEGER NOT NULL DEFAULT 0,
    "status" "ProspectStatus" NOT NULL DEFAULT 'NEW',
    "notes" TEXT,
    "rawPayload" JSONB,
    "searchId" INTEGER,
    "leadId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Prospect_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReviewQr_code_key" ON "ReviewQr"("code");

-- CreateIndex
CREATE INDEX "ReviewQr_staffId_idx" ON "ReviewQr"("staffId");

-- CreateIndex
CREATE INDEX "ProspectSearch_status_idx" ON "ProspectSearch"("status");

-- CreateIndex
CREATE INDEX "ProspectSearch_createdAt_idx" ON "ProspectSearch"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Prospect_placeKey_key" ON "Prospect"("placeKey");

-- CreateIndex
CREATE UNIQUE INDEX "Prospect_leadId_key" ON "Prospect"("leadId");

-- CreateIndex
CREATE INDEX "Prospect_category_idx" ON "Prospect"("category");

-- CreateIndex
CREATE INDEX "Prospect_status_idx" ON "Prospect"("status");

-- CreateIndex
CREATE INDEX "Prospect_city_idx" ON "Prospect"("city");

-- CreateIndex
CREATE INDEX "Prospect_score_idx" ON "Prospect"("score");

-- CreateIndex
CREATE INDEX "Prospect_searchId_idx" ON "Prospect"("searchId");

-- AddForeignKey
ALTER TABLE "ReviewQr" ADD CONSTRAINT "ReviewQr_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_searchId_fkey" FOREIGN KEY ("searchId") REFERENCES "ProspectSearch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

