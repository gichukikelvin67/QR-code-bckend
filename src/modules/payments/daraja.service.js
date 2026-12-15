
import { env } from "../../config/env.js";

const DARAJA_BASE_URL =
  env.DARAJA_ENV === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";

let cachedAccessToken = null;
let tokenExpiresAt = 0;
let tokenRequestPromise = null;

const logDarajaNetworkError = (operation, error) => {
  console.error(`[DARAJA ${operation} NETWORK ERROR]`, {
    message: error?.message,
    cause: error?.cause?.message,
    causeCode: error?.cause?.code,
    causeName: error?.cause?.name,
  });
};

const parseProviderResponse = async (response, operation) => {
  let data;

  try {
    data = await response.json();
  } catch (error) {
    throw new Error(
      `Daraja ${operation} returned an invalid JSON response.`,
      { cause: error }
    );
  }

  return data;
};

/**
 * Obtain and cache a Daraja OAuth access token.
 * Concurrent requests share one token request.
 */
export const getDarajaAccessToken = async () => {
  if (cachedAccessToken && Date.now() < tokenExpiresAt) {
    return cachedAccessToken;
  }

  if (tokenRequestPromise) {
    return tokenRequestPromise;
  }

  tokenRequestPromise = (async () => {
    const credentials = Buffer.from(
      `${env.DARAJA_CONSUMER_KEY}:${env.DARAJA_CONSUMER_SECRET}`
    ).toString("base64");

    let response;

    try {
      response = await fetch(
        `${DARAJA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
        {
          method: "GET",
          headers: {
            Authorization: `Basic ${credentials}`,
          },
          signal: AbortSignal.timeout(15000),
        }
      );
    } catch (error) {
      logDarajaNetworkError("OAUTH", error);

      throw new Error(
        `Daraja authentication request failed: ${error.message}`,
        { cause: error }
      );
    }

    const data = await parseProviderResponse(
      response,
      "OAuth"
    );

    if (!response.ok || !data.access_token) {
      throw new Error(
        data.errorMessage ||
          data.error_description ||
          "Unable to obtain Daraja access token"
      );
    }

    const expiresIn = Number(data.expires_in || 3599);

    cachedAccessToken = data.access_token;

    tokenExpiresAt =
      Date.now() + Math.max(expiresIn - 60, 0) * 1000;

    return cachedAccessToken;
  })();

  try {
    return await tokenRequestPromise;
  } finally {
    tokenRequestPromise = null;
  }
};

/**
 * Generate a Nairobi-time Daraja timestamp and password.
 *
 * Pass a timestamp only when the operation specifically
 * requires an existing timestamp. STK Query uses a new one.
 */
export const generateDarajaPassword = (timestampOverride) => {
  let timestamp = timestampOverride;

  if (!timestamp) {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Nairobi",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());

    const values = Object.fromEntries(
      parts.map((part) => [part.type, part.value])
    );

    timestamp =
      `${values.year}${values.month}${values.day}` +
      `${values.hour}${values.minute}${values.second}`;
  }

  timestamp = String(timestamp);

  if (!/^\d{14}$/.test(timestamp)) {
    throw new Error("Invalid Daraja timestamp");
  }

  const password = Buffer.from(
    `${env.DARAJA_SHORTCODE}${env.DARAJA_PASSKEY}${timestamp}`
  ).toString("base64");

  return {
    password,
    timestamp,
  };
};

/**
 * Initiate an M-Pesa STK Push.
 */
export const initiateDarajaStkPush = async ({
  phoneNumber,
  amount,
  accountReference,
}) => {
  const accessToken = await getDarajaAccessToken();

  const { password, timestamp } =
    generateDarajaPassword();

  let response;

  try {
    response = await fetch(
      `${DARAJA_BASE_URL}/mpesa/stkpush/v1/processrequest`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          BusinessShortCode: env.DARAJA_SHORTCODE,
          Password: password,
          Timestamp: timestamp,
          TransactionType: env.DARAJA_TRANSACTION_TYPE,
          Amount: amount,
          PartyA: phoneNumber,
          PartyB: env.DARAJA_SHORTCODE,
          PhoneNumber: phoneNumber,
          CallBackURL: env.DARAJA_CALLBACK_URL,
          AccountReference: accountReference,
          TransactionDesc: "Restaurant bill payment",
        }),
        signal: AbortSignal.timeout(20000),
      }
    );
  } catch (error) {
    logDarajaNetworkError("STK PUSH", error);
    throw error;
  }

  const data = await parseProviderResponse(
    response,
    "STK Push"
  );

  if (!response.ok || String(data.ResponseCode) !== "0") {
    console.error("Daraja STK API response:", {
      httpStatus: response.status,
      errorCode: data.errorCode,
      errorMessage: data.errorMessage,
      responseCode: data.ResponseCode,
      responseDescription: data.ResponseDescription,
      requestId: data.requestId,
    });

    const error = new Error(
      data.errorMessage ||
        data.ResponseDescription ||
        "Safaricom rejected the STK Push request"
    );

    error.darajaRejected = true;
    error.providerErrorCode = data.errorCode;
    error.providerHttpStatus = response.status;

    throw error;
  }

  if (
    !data.CheckoutRequestID ||
    !data.MerchantRequestID
  ) {
    const error = new Error(
      "Safaricom accepted the STK request but did not return the required request identifiers."
    );

    error.providerAccepted = true;
    throw error;
  }

  return {
    ...data,
    requestTimestamp: timestamp,
  };
};

/**
 * Query an existing STK Push.
 *
 * Important:
 * Every query generates its own current timestamp
 * and matching password.
 */
export const queryDarajaStkPush = async ({
  checkoutRequestId,
}) => {
  if (!checkoutRequestId) {
    throw new Error(
      "Checkout request ID is required"
    );
  }

  const accessToken = await getDarajaAccessToken();

  const { password, timestamp } =
    generateDarajaPassword();

  let response;

  try {
    response = await fetch(
      `${DARAJA_BASE_URL}/mpesa/stkpushquery/v1/query`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          BusinessShortCode: env.DARAJA_SHORTCODE,
          Password: password,
          Timestamp: timestamp,
          CheckoutRequestID: checkoutRequestId,
        }),
        signal: AbortSignal.timeout(20000),
      }
    );
  } catch (error) {
    logDarajaNetworkError("STK QUERY", error);
    throw error;
  }

  const data = await parseProviderResponse(
    response,
    "STK Query"
  );

  if (!response.ok) {
    console.error("Daraja STK Query response:", {
      httpStatus: response.status,
      errorCode: data.errorCode,
      errorMessage: data.errorMessage,
      responseCode: data.ResponseCode,
      responseDescription: data.ResponseDescription,
    });

    const error = new Error(
      data.errorMessage ||
        data.ResponseDescription ||
        "Failed to query M-Pesa STK Push"
    );

    error.providerHttpStatus = response.status;
    error.providerErrorCode = data.errorCode;

    throw error;
  }

  return data;
};
