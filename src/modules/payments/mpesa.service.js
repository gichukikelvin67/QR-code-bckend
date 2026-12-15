
import prisma from "../../config/database.js";

import {
  initiateDarajaStkPush,
  queryDarajaStkPush,
} from "./daraja.service.js";

// --------------------------------------------------
// ERROR HELPER
// --------------------------------------------------

const createError = (message, statusCode) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

// --------------------------------------------------
// MONEY HELPERS
// --------------------------------------------------

const toCents = (value) => {
  const stringValue = String(value);

  if (!/^\d+(\.\d{1,2})?$/.test(stringValue)) {
    throw createError("Invalid monetary amount", 400);
  }

  const [whole, fraction = ""] = stringValue.split(".");

  return (
    BigInt(whole) * 100n +
    BigInt(fraction.padEnd(2, "0"))
  );
};

const formatMoney = (cents) => {
  const whole = cents / 100n;
  const fraction = String(cents % 100n).padStart(2, "0");

  return `${whole}.${fraction}`;
};

// --------------------------------------------------
// PHONE NUMBER HELPER
// --------------------------------------------------

export const normalizeKenyanPhone = (phone) => {
  const digits = String(phone).replace(/\D/g, "");

  if (/^0[17]\d{8}$/.test(digits)) {
    return `254${digits.slice(1)}`;
  }

  if (/^254[17]\d{8}$/.test(digits)) {
    return digits;
  }

  throw createError("Invalid Kenyan phone number", 400);
};

// --------------------------------------------------
// PAYMENT LOOKUP
// --------------------------------------------------

const findPayment = async ({
  restaurantId,
  paymentId,
}) => {
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      restaurantId,
      method: "MPESA",
    },
  });

  if (!payment) {
    throw createError("M-Pesa payment not found", 404);
  }

  return payment;
};

// --------------------------------------------------
// ATTACH VERIFIED RECEIPT
// --------------------------------------------------

export const attachMpesaReceipt = async ({
  paymentId,
  receipt,
}) => {
  if (
    typeof receipt !== "string" ||
    !/^[A-Za-z0-9]{5,30}$/.test(receipt)
  ) {
    throw createError("Invalid M-Pesa receipt number", 400);
  }

  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({
      where: { id: paymentId },
    });

    if (!payment) {
      throw createError("Payment not found", 404);
    }

    if (payment.status !== "COMPLETED") {
      throw createError(
        "A receipt can only be attached to a completed payment",
        409
      );
    }

    if (
      payment.transactionId &&
      payment.transactionId !== receipt
    ) {
      throw createError(
        "Payment already has a different M-Pesa receipt",
        409
      );
    }

    const existingReceipt = await tx.payment.findFirst({
      where: {
        transactionId: receipt,
        NOT: { id: paymentId },
      },
      select: { id: true },
    });

    if (existingReceipt) {
      throw createError(
        "This M-Pesa receipt is already assigned to another payment",
        409
      );
    }

    await tx.payment.updateMany({
      where: {
        id: paymentId,
        status: "COMPLETED",
        OR: [
          { transactionId: null },
          { transactionId: receipt },
        ],
      },
      data: {
        transactionId: receipt,
        reference: receipt,
      },
    });

    return tx.payment.findUnique({
      where: { id: paymentId },
    });
  });
};

// --------------------------------------------------
// RECONCILE EXISTING M-PESA PAYMENT
// --------------------------------------------------

export const reconcileMpesaPayment = async ({
  restaurantId,
  paymentId,
}) => {
  const payment = await findPayment({
    restaurantId,
    paymentId,
  });

  if (
    ["COMPLETED", "FAILED", "REVERSED"].includes(
      payment.status
    )
  ) {
    return {
      payment,
      reconciled: false,
      message: "Payment already has a final status",
    };
  }

  if (!payment.checkoutRequestId) {
    throw createError(
      "This payment does not have a CheckoutRequestID. Manual investigation is required before retrying.",
      409
    );
  }

  // Query Safaricom outside the database transaction.
  const result = await queryDarajaStkPush({
    checkoutRequestId: payment.checkoutRequestId,
  });

  if (String(result.ResponseCode) !== "0") {
    return {
      payment,
      reconciled: false,
      providerResponse: result,
      message: "Safaricom did not accept the status query",
    };
  }

  const resultCode =
    result.ResultCode === undefined ||
    result.ResultCode === null
      ? null
      : String(result.ResultCode);

  if (resultCode === null) {
    return {
      payment,
      reconciled: false,
      providerResponse: result,
      message: "Payment is awaiting a final result",
    };
  }

  // --------------------------------------------------
  // SUCCESSFUL PAYMENT
  // --------------------------------------------------

  if (resultCode === "0") {
    let updated;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        updated = await prisma.$transaction(
          async (tx) => {
            const current = await tx.payment.findFirst({
              where: {
                id: paymentId,
                restaurantId,
                method: "MPESA",
              },
            });

            if (!current) {
              throw createError(
                "Payment not found",
                404
              );
            }

            if (current.status === "COMPLETED") {
              return current;
            }

            if (
              !["PENDING", "PROCESSING"].includes(
                current.status
              )
            ) {
              return current;
            }

            const bill = await tx.bill.findFirst({
              where: {
                id: current.billId,
                restaurantId,
              },
            });

            if (!bill) {
              throw createError(
                "Associated bill not found",
                404
              );
            }

            if (
              ["PAID", "VOIDED"].includes(bill.status)
            ) {
              throw createError(
                "Bill cannot accept this payment",
                409
              );
            }

            const paidCents = toCents(bill.amountPaid);
            const totalCents = toCents(bill.total);
            const paymentCents = toCents(current.amount);

            const newPaidCents =
              paidCents + paymentCents;

            if (newPaidCents > totalCents) {
              throw createError(
                "Confirmed payment would exceed the bill total",
                409
              );
            }

            const newBalanceCents =
              totalCents - newPaidCents;

            const paymentUpdate =
              await tx.payment.updateMany({
                where: {
                  id: current.id,
                  status: {
                    in: ["PENDING", "PROCESSING"],
                  },
                },
                data: {
                  status: "COMPLETED",
                  verifiedAt: new Date(),
                  failureReason: null,
                },
              });

            if (paymentUpdate.count === 1) {
              await tx.bill.update({
                where: { id: bill.id },
                data: {
                  amountPaid: formatMoney(newPaidCents),
                  balance: formatMoney(newBalanceCents),
                  status:
                    newBalanceCents === 0n
                      ? "PAID"
                      : "PARTIALLY_PAID",
                },
              });
            }

            return tx.payment.findUnique({
              where: { id: current.id },
            });
          },
          {
            isolationLevel: "Serializable",
          }
        );

        break;
      } catch (error) {
        if (
          error.code === "P2034" &&
          attempt < 3
        ) {
          continue;
        }

        throw error;
      }
    }

    return {
      payment: updated,
      reconciled:
        updated?.status === "COMPLETED",
      providerResponse: result,
    };
  }

  // --------------------------------------------------
  // KNOWN FAILURE RESULTS
  // --------------------------------------------------

  // Retain the existing explicitly handled result codes.
  // Do not assume every unknown non-zero code means failure.
  if (["1032", "1037"].includes(resultCode)) {
    await prisma.payment.updateMany({
      where: {
        id: paymentId,
        restaurantId,
        status: {
          in: ["PENDING", "PROCESSING"],
        },
      },
      data: {
        status: "FAILED",
        failureReason:
          result.ResultDesc ||
          "M-Pesa request failed",
      },
    });

    return {
      payment: await findPayment({
        restaurantId,
        paymentId,
      }),
      reconciled: true,
      providerResponse: result,
    };
  }

  return {
    payment,
    reconciled: false,
    providerResponse: result,
    message:
      "Unrecognized result. Payment remains pending for investigation.",
  };
};

// --------------------------------------------------
// INITIATE M-PESA STK PUSH
// --------------------------------------------------

export const initiateMpesaPayment = async ({
  restaurantId,
  billId,
  phoneNumber,
  amount,
  idempotencyKey,
}) => {
  const phone = normalizeKenyanPhone(phoneNumber);
  const amountCents = toCents(amount);

  if (
    amountCents <= 0n ||
    amountCents % 100n !== 0n
  ) {
    throw createError(
      "M-Pesa amount must be a positive whole KES amount",
      400
    );
  }

  if (
    typeof idempotencyKey !== "string" ||
    !idempotencyKey.trim()
  ) {
    throw createError(
      "An idempotency key is required",
      400
    );
  }

  const normalizedKey = idempotencyKey.trim();

  let payment;

  // --------------------------------------------------
  // RESERVE PAYMENT
  // --------------------------------------------------

  try {
    const reservation = await prisma.$transaction(
      async (tx) => {
        const existing =
          await tx.payment.findUnique({
            where: {
              restaurantId_idempotencyKey: {
                restaurantId,
                idempotencyKey: normalizedKey,
              },
            },
          });

        if (existing) {
          if (
            existing.billId !== billId ||
            existing.method !== "MPESA" ||
            toCents(existing.amount) !== amountCents ||
            existing.phoneNumber !== phone
          ) {
            throw createError(
              "This idempotency key was already used for another payment",
              409
            );
          }

          return {
            payment: existing,
            duplicate: true,
          };
        }

        const bill = await tx.bill.findFirst({
          where: {
            id: billId,
            restaurantId,
          },
        });

        if (!bill) {
          throw createError("Bill not found", 404);
        }

        if (
          ["PAID", "VOIDED"].includes(bill.status)
        ) {
          throw createError(
            "This bill cannot accept payments",
            409
          );
        }

        const pending =
          await tx.payment.aggregate({
            where: {
              restaurantId,
              billId,
              status: {
                in: ["PENDING", "PROCESSING"],
              },
            },
            _sum: {
              amount: true,
            },
          });

        const reservedCents = toCents(
          pending._sum.amount ?? "0"
        );

        const availableCents =
          toCents(bill.total) -
          toCents(bill.amountPaid) -
          reservedCents;

        if (amountCents > availableCents) {
          throw createError(
            "Payment exceeds the available bill balance",
            409
          );
        }

        const created = await tx.payment.create({
          data: {
            restaurantId,
            billId,
            method: "MPESA",
            status: "PENDING",
            amount: formatMoney(amountCents),
            idempotencyKey: normalizedKey,
            phoneNumber: phone,
          },
        });

        return {
          payment: created,
          duplicate: false,
        };
      },
      {
        isolationLevel: "Serializable",
      }
    );

    payment = reservation.payment;

    if (reservation.duplicate) {
      return {
        payment,
        duplicate: true,
        message: "Existing payment request returned",
      };
    }
  } catch (error) {
    if (error.code === "P2034") {
      throw createError(
        "The bill changed during payment initiation. Retry using the same idempotency key.",
        409
      );
    }

    throw error;
  }

  // --------------------------------------------------
  // SEND STK PUSH
  // --------------------------------------------------

  try {
    const stkResponse = await initiateDarajaStkPush({
      phoneNumber: phone,
      amount: Number(amountCents / 100n),
      accountReference: payment.id.slice(0, 12),
    });

    // Persist provider identifiers immediately.
    const updatedPayment = await prisma.payment.update({
      where: { id: payment.id },
      data: {
        status: "PROCESSING",
        checkoutRequestId:
          stkResponse.CheckoutRequestID,
        merchantRequestId:
          stkResponse.MerchantRequestID,
        darajaTimestamp:
          stkResponse.requestTimestamp,

        // Do not store ResponseCode as a transaction reference.
        // The actual M-Pesa receipt is saved after verification.
      },
    });

    return {
      payment: updatedPayment,
      duplicate: false,
      stk: {
        merchantRequestId:
          stkResponse.MerchantRequestID,
        checkoutRequestId:
          stkResponse.CheckoutRequestID,
        responseDescription:
          stkResponse.ResponseDescription,
        customerMessage:
          stkResponse.CustomerMessage,
      },
    };
  } catch (error) {
    console.error("Daraja STK Push failure:", {
      message: error?.message,
      name: error?.name,
      code: error?.code,
      statusCode: error?.statusCode,
      cause: error?.cause?.message,
      causeCode: error?.cause?.code,
      darajaRejected: error?.darajaRejected ?? false,
      providerAccepted: error?.providerAccepted ?? false,
      providerErrorCode: error?.providerErrorCode,
      providerHttpStatus: error?.providerHttpStatus,
    });

    // Confirmed rejection: Safaricom rejected the request.
    if (error.darajaRejected) {
      await prisma.payment.updateMany({
        where: {
          id: payment.id,
          status: "PENDING",
        },
        data: {
          status: "FAILED",
          failureReason: error.message,
        },
      });

      throw createError(error.message, 502);
    }

    // Uncertain outcome:
    // Never automatically retry an STK request here.
    await prisma.payment.updateMany({
      where: {
        id: payment.id,
        status: {
          in: ["PENDING", "PROCESSING"],
        },
      },
      data: {
        failureReason:
          "STK request outcome is uncertain. Await reconciliation or manual investigation before retrying.",
      },
    });

    throw createError(
      "Unable to confirm the STK Push request. Check the payment status before starting another attempt.",
      503
    );
  }
};

// --------------------------------------------------
// GET PAYMENT STATUS
// --------------------------------------------------

export const getMpesaPaymentStatus = async ({
  restaurantId,
  paymentId,
}) => {
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      restaurantId,
      method: "MPESA",
    },
    select: {
      id: true,
      method: true,
      status: true,
      amount: true,
      phoneNumber: true,
      reference: true,
      transactionId: true,
      checkoutRequestId: true,
      merchantRequestId: true,
      failureReason: true,
      verifiedAt: true,
      createdAt: true,
      updatedAt: true,
      bill: {
        select: {
          id: true,
          billNumber: true,
          status: true,
          total: true,
          amountPaid: true,
          balance: true,
        },
      },
    },
  });

  if (!payment) {
    throw createError(
      "M-Pesa payment not found",
      404
    );
  }

  return payment;
};
