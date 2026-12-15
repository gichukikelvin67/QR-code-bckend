-- AlterTable
ALTER TABLE "DiningSession" ADD COLUMN     "customerId" TEXT;

-- CreateIndex
CREATE INDEX "DiningSession_customerId_status_idx" ON "DiningSession"("customerId", "status");

-- AddForeignKey
ALTER TABLE "DiningSession" ADD CONSTRAINT "DiningSession_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
