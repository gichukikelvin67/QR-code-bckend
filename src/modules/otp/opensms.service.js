
import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";

const REQUEST_TIMEOUT_MS = 10000;

function createError(message, statusCode = 502) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function getConfiguration() {
  const apiKey = env.OPENSMS_API_KEY;
  const baseUrl = env.OPENSMS_BASE_URL.replace(/\/+$/, "");

  if (!apiKey) {
    throw createError(
      "Phone verification is currently unavailable.",
      503
    );
  }

  return { apiKey, baseUrl };
}

async function opensmsRequest(path, body, options = {}) {
  const { apiKey, baseUrl } = getConfiguration();

  let response;

  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(options.idempotencyKey
          ? { "Idempotency-Key": options.idempotencyKey }
          : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw createError(
      "Unable to reach the phone verification provider. Please try again.",
      503
    );
  }

  let result;

  try {
    result = await response.json();
  } catch {
    throw createError(
      "The phone verification provider returned an invalid response.",
      502
    );
  }

  if (!response.ok) {
    const statusCode =
      response.status === 429
        ? 429
        : response.status === 401
          ? 503
          : response.status >= 500
            ? 503
            : 502;

    throw createError(
      result.detail ||
        "The phone verification provider could not complete the request.",
      statusCode
    );
  }

  return result;
}

/**
 * Request a new OTP from OpenSMS.
 *
 * The idempotency key should be generated once per send attempt
 * and reused only when retrying that same attempt.
 */
export async function sendOpenSmsOtp({
  phone,
  idempotencyKey = randomUUID(),
  length = 6,
  ttlSeconds = 300,
}) {
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
    throw createError(
      "Phone number must be in international E.164 format.",
      400
    );
  }

  if (
    typeof idempotencyKey !== "string" ||
    idempotencyKey.length < 1 ||
    idempotencyKey.length > 255
  ) {
    throw createError("Invalid OTP request key.", 400);
  }

  const result = await opensmsRequest(
    "/v1/otp/send",
    {
      to: phone,
      length,
      ttl_seconds: ttlSeconds,
    },
    { idempotencyKey }
  );

  if (
    typeof result.otp_id !== "string" ||
    !result.otp_id
  ) {
    throw createError(
      "The verification provider did not return a valid OTP reference.",
      502
    );
  }

  return {
    otpId: result.otp_id,
  };
}

/**
 * Verify an OTP using the provider's private OTP reference.
 */
export async function verifyOpenSmsOtp({
  otpId,
  code,
}) {
  if (
    typeof otpId !== "string" ||
    typeof code !== "string" ||
    !/^\d{4,10}$/.test(code)
  ) {
    throw createError("Invalid verification details.", 400);
  }

  const result = await opensmsRequest(
    "/v1/otp/verify",
    {
      otp_id: otpId,
      code,
    }
  );

  if (typeof result.valid !== "boolean") {
    throw createError(
      "The verification provider returned an invalid result.",
      502
    );
  }

  return {
    valid: result.valid,
    attemptsLeft:
      Number.isInteger(result.attempts_left)
        ? result.attempts_left
        : null,
  };
}
