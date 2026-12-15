-- CreateTable
CREATE TABLE "CustomerPhoneVerification" (
    "id" TEXT NOT NULL,
    "restaurantId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "providerOtpId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomerPhoneVerification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CustomerPhoneVerification_providerOtpId_key" ON "CustomerPhoneVerification"("providerOtpId");

-- CreateIndex
CREATE INDEX "CustomerPhoneVerification_restaurantId_sessionId_phone_idx" ON "CustomerPhoneVerification"("restaurantId", "sessionId", "phone");

-- CreateIndex
CREATE INDEX "CustomerPhoneVerification_expiresAt_idx" ON "CustomerPhoneVerification"("expiresAt");
