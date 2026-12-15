-- AddForeignKey
ALTER TABLE "CustomerPhoneVerification" ADD CONSTRAINT "CustomerPhoneVerification_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerPhoneVerification" ADD CONSTRAINT "CustomerPhoneVerification_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "DiningSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
