-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "itemImageUrl" TEXT,
ADD COLUMN     "preparationReadyAt" TIMESTAMP(3),
ADD COLUMN     "preparationStartedAt" TIMESTAMP(3);
