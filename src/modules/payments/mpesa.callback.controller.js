
import prisma from "../../config/database.js";

import { createAuditLog } from "../audits/audit.service.js";

import {
  reconcileMpesaPayment,
  attachMpesaReceipt,
} from "./mpesa.service.js";

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

const toCents = (value) => {
  const stringValue = String(value);

  if (!/^\d+(\.\d{1,2})?$/.test(stringValue)) {
    throw new Error("Invalid callback monetary amount");
  }

  const [whole, fraction = ""] = stringValue.split(".");

  return (
    BigInt(whole) * 100n +
    BigInt(fraction.padEnd(2, "0"))
  );
};

const normalizePhone = (phone) => {
  const digits = String(phone ?? "").replace(/\D/g, "");

  if (/^0[17]\d{8}$/.test(digits)) {
    return `254${digits.slice(1)}`;
  }

  if (/^254[17]\d{8}$/.test(digits)) {
    return digits;
  }

  throw new Error("Invalid callback phone number");
};

const getMetadata = (items = []) => {
  if (!Array.isArray(items)) {
    return {};
  }

  return Object.fromEntries(
    items
      .filter(
        (item) =>
          item &&
          typeof item.Name === "string" &&
          item.Value !== undefined &&
          item.Value !== null
      )
      .map((item) => [item.Name, item.Value])
  );
};

const updateCallbackEvent = async (eventId, data) => {
  await prisma.paymentCallbackEvent.update({
    where: { id: eventId },
    data: {
      ...data,
      processedAt: new Date(),
    },
  });
};

// --------------------------------------------------
// AUDIT LOGGING
// --------------------------------------------------

const recordPaymentAudit = async ({
  payment,
  action,
  description,
  metadata = {},
}) => {
  try {
    await createAuditLog({
      restaurantId: payment.restaurantId,
      userId: null,
      action,
      resource: "PAYMENT",
      resourceId: payment.id,
      description,
      metadata,
    });
  } catch (error) {
    console.error("M-Pesa audit logging failed:", {
      message: error?.message,
    });
  }
};

// --------------------------------------------------
// CALLBACK REVIEW HELPER
// --------------------------------------------------

const markForReview = async ({
  eventId,
  payment,
  reason,
  description,
  metadata = {},
}) => {
  await updateCallbackEvent(eventId, {
    processingStatus: "REVIEW_REQUIRED",
    processingError: reason,
  });

  if (payment) {
    await recordPaymentAudit({
      payment,
      action: "MPESA_PAYMENT_REVIEW_REQUIRED",
      description,
      metadata: {
        callbackEventId: eventId,
        reason,
        ...metadata,
      },
    });
  }
};

// --------------------------------------------------
// CALLBACK CONTROLLER
// --------------------------------------------------

export const mpesaCallbackController = async (req, res) => {
  let eventId;
  let paymentForAudit;

  try {
    const callback = req.body?.Body?.stkCallback;

    const checkoutRequestId =
      callback?.CheckoutRequestID || "UNKNOWN";

    // --------------------------------------------------
    // SAVE CALLBACK EVENT FIRST
    // --------------------------------------------------

    const event = await prisma.paymentCallbackEvent.create({
      data: {
        checkoutRequestId,
        resultCode:
          callback?.ResultCode !== undefined &&
          callback?.ResultCode !== null
            ? String(callback.ResultCode)
            : null,
        resultDesc: callback?.ResultDesc || null,
        payload: req.body ?? {},
        processingStatus: "RECEIVED",
      },
    });

    eventId = event.id;

    // --------------------------------------------------
    // VALIDATE CALLBACK STRUCTURE
    // --------------------------------------------------

    if (
      !callback ||
      typeof callback.CheckoutRequestID !== "string" ||
      !callback.CheckoutRequestID.trim() ||
      typeof callback.MerchantRequestID !== "string" ||
      !callback.MerchantRequestID.trim() ||
      callback.ResultCode === undefined ||
      callback.ResultCode === null ||
      !Number.isInteger(Number(callback.ResultCode))
    ) {
      await updateCallbackEvent(eventId, {
        processingStatus: "FAILED",
        processingError: "Invalid STK callback structure",
      });

      return res.status(200).json({
        ResultCode: 0,
        ResultDesc: "Callback recorded for investigation",
      });
    }

    const {
      CheckoutRequestID,
      MerchantRequestID,
      ResultCode,
      CallbackMetadata,
    } = callback;

    // --------------------------------------------------
    // FIND PAYMENT
    // --------------------------------------------------

    const payment = await prisma.payment.findUnique({
      where: {
        checkoutRequestId: CheckoutRequestID,
      },
    });

    if (!payment) {
      await updateCallbackEvent(eventId, {
        processingStatus: "UNMATCHED",
        processingError:
          "No payment found for this CheckoutRequestID",
      });

      return res.status(200).json({
        ResultCode: 0,
        ResultDesc: "Callback recorded for investigation",
      });
    }

    paymentForAudit = payment;

    await prisma.paymentCallbackEvent.update({
      where: { id: eventId },
      data: {
        paymentId: payment.id,
      },
    });

    await recordPaymentAudit({
      payment,
      action: "MPESA_CALLBACK_RECEIVED",
      description: "An M-Pesa STK callback was received.",
      metadata: {
        callbackEventId: eventId,
        checkoutRequestId: CheckoutRequestID,
        merchantRequestId: MerchantRequestID,
        resultCode: String(ResultCode),
      },
    });

    // --------------------------------------------------
    // VERIFY MERCHANT REQUEST ID
    // --------------------------------------------------

    if (
      !payment.merchantRequestId ||
      payment.merchantRequestId !== MerchantRequestID
    ) {
      await markForReview({
        eventId,
        payment,
        reason:
          "MerchantRequestID does not match the stored payment request",
        description:
          "M-Pesa callback request identifiers did not match.",
        metadata: {
          checkoutRequestId: CheckoutRequestID,
          callbackMerchantRequestId: MerchantRequestID,
          storedMerchantRequestId:
            payment.merchantRequestId,
        },
      });

      return res.status(200).json({
        ResultCode: 0,
        ResultDesc: "Callback recorded for investigation",
      });
    }

    // --------------------------------------------------
    // EXTRACT CALLBACK METADATA
    // --------------------------------------------------

    const metadata = getMetadata(
      CallbackMetadata?.Item || []
    );

    const receipt =
      metadata.MpesaReceiptNumber !== undefined
        ? String(metadata.MpesaReceiptNumber)
        : null;

    // --------------------------------------------------
    // ALREADY TERMINAL PAYMENT
    // --------------------------------------------------

    if (
      ["FAILED", "REVERSED"].includes(payment.status)
    ) {
      await updateCallbackEvent(eventId, {
        processingStatus: "DUPLICATE",
      });

      await recordPaymentAudit({
        payment,
        action: "MPESA_CALLBACK_DUPLICATE",
        description:
          "A callback was received for a payment already marked failed or reversed.",
        metadata: {
          callbackEventId: eventId,
          paymentStatus: payment.status,
        },
      });

      return res.status(200).json({
        ResultCode: 0,
        ResultDesc: "Callback already processed",
      });
    }

    // --------------------------------------------------
    // VALIDATE SUCCESSFUL CALLBACK DETAILS
    // --------------------------------------------------

    if (Number(ResultCode) === 0) {
      const amount = metadata.Amount;
      const phoneNumber = metadata.PhoneNumber;

      if (
        amount === undefined ||
        !receipt ||
        phoneNumber === undefined
      ) {
        await markForReview({
          eventId,
          payment,
          reason:
            "Successful callback has incomplete transaction details",
          description:
            "Successful callback did not contain all required transaction details.",
          metadata: {
            checkoutRequestId: CheckoutRequestID,
          },
        });

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: "Callback recorded; verification required",
        });
      }

      // --------------------------------------------------
      // VERIFY AMOUNT
      // --------------------------------------------------

      if (toCents(amount) !== toCents(payment.amount)) {
        await markForReview({
          eventId,
          payment,
          reason:
            "Callback amount does not match the payment amount",
          description:
            "M-Pesa callback amount did not match the payment record.",
          metadata: {
            callbackAmount: String(amount),
            expectedAmount: String(payment.amount),
          },
        });

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: "Callback recorded for investigation",
        });
      }

      // --------------------------------------------------
      // VERIFY PHONE NUMBER
      // --------------------------------------------------

      if (
        normalizePhone(phoneNumber) !==
        normalizePhone(payment.phoneNumber)
      ) {
        await markForReview({
          eventId,
          payment,
          reason:
            "Callback phone number does not match the payment phone number",
          description:
            "M-Pesa callback phone number did not match the payment record.",
          metadata: {
            callbackPhone: normalizePhone(phoneNumber),
            expectedPhone: normalizePhone(
              payment.phoneNumber
            ),
          },
        });

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: "Callback recorded for investigation",
        });
      }

      // --------------------------------------------------
      // ALREADY COMPLETED: VERIFY RECEIPT CONSISTENCY
      // --------------------------------------------------

      if (payment.status === "COMPLETED") {
        try {
          await attachMpesaReceipt({
            paymentId: payment.id,
            receipt,
          });
        } catch (error) {
          await markForReview({
            eventId,
            payment,
            reason: error.message,
            description:
              "A duplicate successful callback contained a receipt that could not be attached.",
            metadata: {
              receipt,
            },
          });

          return res.status(200).json({
            ResultCode: 0,
            ResultDesc: "Callback recorded for investigation",
          });
        }

        await updateCallbackEvent(eventId, {
          processingStatus: "DUPLICATE",
        });

        await recordPaymentAudit({
          payment,
          action: "MPESA_CALLBACK_DUPLICATE",
          description:
            "A duplicate successful callback was received for an already completed payment.",
          metadata: {
            callbackEventId: eventId,
            receipt,
          },
        });

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc: "Duplicate callback recorded",
        });
      }

      // --------------------------------------------------
      // RECONCILE WITH SAFARICOM
      // --------------------------------------------------

      const reconciliation =
        await reconcileMpesaPayment({
          restaurantId: payment.restaurantId,
          paymentId: payment.id,
        });

      if (
        reconciliation.payment?.status !== "COMPLETED"
      ) {
        await markForReview({
          eventId,
          payment,
          reason:
            reconciliation.message ||
            "Safaricom has not confirmed successful payment",
          description:
            "Successful callback is awaiting independent payment reconciliation.",
          metadata: {
            callbackEventId: eventId,
            reconciliationStatus:
              reconciliation.payment?.status || "UNKNOWN",
          },
        });

        return res.status(200).json({
          ResultCode: 0,
          ResultDesc:
            "Callback recorded; payment verification pending",
        });
      }

      // --------------------------------------------------
      // ATTACH VERIFIED RECEIPT
      // --------------------------------------------------

      await attachMpesaReceipt({
        paymentId: payment.id,
        receipt,
      });

      await updateCallbackEvent(eventId, {
        processingStatus: "PROCESSED",
        processingError: null,
      });

      await recordPaymentAudit({
        payment,
        action: "MPESA_PAYMENT_CONFIRMED",
        description:
          "M-Pesa payment was confirmed through reconciliation.",
        metadata: {
          callbackEventId: eventId,
          paymentStatus: "COMPLETED",
          receipt,
          verificationMethod: "STK_QUERY_AND_CALLBACK_VALIDATION",
        },
      });

      return res.status(200).json({
        ResultCode: 0,
        ResultDesc: "Callback successfully processed",
      });
    }

    // --------------------------------------------------
    // NON-SUCCESS CALLBACK
    // --------------------------------------------------

    // A callback failure alone does not determine final status.
    const reconciliation =
      await reconcileMpesaPayment({
        restaurantId: payment.restaurantId,
        paymentId: payment.id,
      });

    const finalStatus =
      reconciliation.payment?.status;

    const confirmedFailure = ["FAILED", "REVERSED"].includes(
      finalStatus
    );

    await updateCallbackEvent(eventId, {
      processingStatus: confirmedFailure
        ? "PROCESSED"
        : "AWAITING_VERIFICATION",
      processingError:
        reconciliation.message || null,
    });

    if (confirmedFailure) {
      await recordPaymentAudit({
        payment,
        action: "MPESA_PAYMENT_FAILED",
        description:
          "M-Pesa reconciliation confirmed an unsuccessful payment.",
        metadata: {
          callbackEventId: eventId,
          paymentStatus: finalStatus,
          verificationMethod: "STK_QUERY",
          resultCode: String(ResultCode),
        },
      });
    } else {
      await recordPaymentAudit({
        payment,
        action: "MPESA_PAYMENT_REVIEW_REQUIRED",
        description:
          "M-Pesa callback reported failure but final payment status is not confirmed.",
        metadata: {
          callbackEventId: eventId,
          paymentStatus: finalStatus || "UNKNOWN",
          resultCode: String(ResultCode),
        },
      });
    }

    return res.status(200).json({
      ResultCode: 0,
      ResultDesc: "Callback recorded and reconciled",
    });
  } catch (error) {
    console.error("M-Pesa callback processing error:", {
      message: error?.message,
      name: error?.name,
      code: error?.code,
    });

    if (eventId) {
      try {
        await updateCallbackEvent(eventId, {
          processingStatus: "FAILED",
          processingError: error.message,
        });
      } catch (loggingError) {
        console.error(
          "Callback event update failed:",
          loggingError?.message
        );
      }
    }

    if (paymentForAudit) {
      await recordPaymentAudit({
        payment: paymentForAudit,
        action: "MPESA_CALLBACK_PROCESSING_ERROR",
        description:
          "An error occurred while processing an M-Pesa callback.",
        metadata: {
          callbackEventId: eventId || null,
          errorType: error.name || "UNKNOWN_ERROR",
        },
      });
    }

    // Return a failure response so Safaricom can retry
    // according to its callback delivery behavior.
    return res.status(500).json({
      ResultCode: 1,
      ResultDesc: "Callback processing failed",
    });
  }
};
