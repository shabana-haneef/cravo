-- CreateEnum (idempotent)
DO $$
BEGIN
  CREATE TYPE "public"."DelhiveryWaybillStatus" AS ENUM ('AVAILABLE', 'RESERVED', 'USED', 'RELEASED', 'EXPIRED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- AlterTable
ALTER TABLE "public"."Seller"
  ADD COLUMN IF NOT EXISTS "delhiveryWarehouseName" TEXT,
  ADD COLUMN IF NOT EXISTS "pickupCountry" TEXT DEFAULT 'India',
  ADD COLUMN IF NOT EXISTS "returnAddress" TEXT,
  ADD COLUMN IF NOT EXISTS "returnAddressSameAsPickup" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "returnCity" TEXT,
  ADD COLUMN IF NOT EXISTS "returnCountry" TEXT DEFAULT 'India',
  ADD COLUMN IF NOT EXISTS "returnPincode" TEXT,
  ADD COLUMN IF NOT EXISTS "returnState" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "public"."DelhiveryWaybill" (
    "id" TEXT NOT NULL,
    "waybill" TEXT NOT NULL,
    "status" "public"."DelhiveryWaybillStatus" NOT NULL DEFAULT 'AVAILABLE',
    "reservedAt" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "reservedFor" TEXT,
    "orderId" TEXT,
    "deliveryId" TEXT,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DelhiveryWaybill_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DelhiveryWaybill_waybill_key" ON "public"."DelhiveryWaybill"("waybill");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DelhiveryWaybill_status_idx" ON "public"."DelhiveryWaybill"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DelhiveryWaybill_orderId_idx" ON "public"."DelhiveryWaybill"("orderId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DelhiveryWaybill_deliveryId_idx" ON "public"."DelhiveryWaybill"("deliveryId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DelhiveryWaybill_status_createdAt_idx" ON "public"."DelhiveryWaybill"("status", "createdAt");
