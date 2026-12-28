-- CreateEnum
CREATE TYPE "OrderLineKind" AS ENUM ('ITEM', 'CHARGE');

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "discount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "expectedDate" TIMESTAMP(3),
ADD COLUMN     "gstPercent" DOUBLE PRECISION,
ADD COLUMN     "quotationId" INTEGER,
ADD COLUMN     "stockIssuedAt" TIMESTAMP(3),
ALTER COLUMN "productId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "orderId" INTEGER;

-- AlterTable
ALTER TABLE "InvoiceItem" ALTER COLUMN "productId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "productId" INTEGER,
    "kind" "OrderLineKind" NOT NULL DEFAULT 'ITEM',
    "name" TEXT NOT NULL,
    "sku" TEXT,
    "description" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "price" INTEGER NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrderItem_orderId_idx" ON "OrderItem"("orderId");

-- CreateIndex
CREATE INDEX "OrderItem_productId_idx" ON "OrderItem"("productId");

-- CreateIndex
CREATE INDEX "Order_quotationId_idx" ON "Order"("quotationId");

-- CreateIndex
CREATE INDEX "Invoice_orderId_idx" ON "Invoice"("orderId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Existing orders become one-line orders, so every screen reads the same shape.
INSERT INTO "OrderItem" ("orderId", "productId", "kind", "name", "sku", "quantity", "price", "sortOrder")
SELECT o."id", o."productId", 'ITEM', p."name", p."sku", o."quantity",
       CASE WHEN o."quantity" > 0 THEN ROUND(o."amount"::numeric / o."quantity")::int ELSE o."amount" END, 0
FROM "Order" o
JOIN "Product" p ON p."id" = o."productId";

-- Store and Shopify orders took stock when they were created: never take it again.
UPDATE "Order" SET "stockIssuedAt" = "createdAt" WHERE "source" IN ('STORE', 'SHOPIFY');
