const dayjs = require("./dayjs");
const { fetchChatMessages } = require("./chatClient");
const { parseImageAttendanceEntries } = require("./parser");
const { evaluateAttendance, evaluateCheckIns } = require("./rules");
const {
  buildAttendanceAlert,
  buildCheckInAttendanceAlert,
  buildErrorAlert,
  sendTelegramMessage,
} = require("./notifier/telegram");

const DEFAULT_CHECK_ATTEMPTS = 3;
const ATTENDANCE_SCAN_START_HOUR = 6;

function getCheckAttempts(config) {
  return config.check?.attempts || DEFAULT_CHECK_ATTEMPTS;
}

const DEFAULT_RETRY_WAIT_MS = 10000;
const MAX_RETRY_WAIT_MS = 60000;

function getRetryWaitMs(config) {
  return config.check?.retryWaitMs ?? DEFAULT_RETRY_WAIT_MS;
}

// Exponential backoff: base, 2x base, 4x base ... capped at MAX_RETRY_WAIT_MS.
function retryDelayMs(baseMs, attempt) {
  return Math.min(baseMs * 2 ** (attempt - 1), MAX_RETRY_WAIT_MS);
}

function abortReason(signal) {
  return signal.reason ?? new Error("Check aborted.");
}

function wait(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeoutId);
      reject(abortReason(signal));
    };
    const timeoutId = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function minutesAt(now) {
  return now.hour() * 60 + now.minute();
}

function attendanceScanStart(now) {
  return now
    .startOf("day")
    .hour(ATTENDANCE_SCAN_START_HOUR)
    .minute(0)
    .second(0)
    .millisecond(0)
    .toISOString();
}

function formatStatusLine(statuses) {
  return statuses
    .map(
      (status) =>
        `${status.userName}:${status.shouldAlert ? "ALERT" : status.skipCheckoutCheck ? "SKIP" : "OK"}`,
    )
    .join(", ");
}

async function collectImageAttendanceWithRetries(
  config,
  now,
  mode,
  trigger,
  { signal } = {},
) {
  const attempts = getCheckAttempts(config);
  const retryWaitMs = getRetryWaitMs(config);
  const attemptsLog = [];
  let scannedMessages = 0;
  let successfulAttempts = 0;
  let evaluation = null;
  const entriesById = new Map();
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal?.aborted) {
      throw abortReason(signal);
    }

    try {
      const messages = await fetchChatMessages(config, {
        oldestRequiredAt: attendanceScanStart(now),
        requireUploadedImage: true,
        ...(signal ? { signal } : {}),
      });
      const parsed = parseImageAttendanceEntries(messages, {
        targetDate: now,
        timezone: config.timezone,
        watchUsers: config.watchUsers,
      });
      const countBefore = entriesById.size;
      for (const entry of parsed.entries) {
        entriesById.set(entry.id, entry);
      }
      const addedEntries = entriesById.size - countBefore;
      const entries = [...entriesById.values()].sort((left, right) =>
        left.sentAt.localeCompare(right.sentAt),
      );
      scannedMessages += parsed.scannedMessages;
      successfulAttempts += 1;

      evaluation =
        mode === "checkin"
          ? evaluateCheckIns(entries, {
              watchUsers: config.watchUsers,
              asOfMinutes: Math.min(
                minutesAt(now),
                config.checkIn.cutoffMinutes,
              ),
            })
          : evaluateAttendance(entries, {
              watchUsers: config.watchUsers,
              checkInCutoffMinutes: config.checkIn.cutoffMinutes,
              asOfMinutes: minutesAt(now),
            });

      const unresolvedUsers = evaluation.alertUsers.map(
        (status) => status.userName,
      );
      attemptsLog.push({
        attempt,
        scannedMessages: parsed.scannedMessages,
        parsedEntries: parsed.entries.length,
        addedEntries,
        unresolvedUsers,
      });

      console.log(
        `[${now.format("YYYY-MM-DD")}] trigger=${trigger} mode=${mode} attempt=${attempt}/${attempts} scanned=${parsed.scannedMessages} matchedImages=${parsed.entries.length} added=${addedEntries} unresolved=${unresolvedUsers.length}`,
      );
      if (unresolvedUsers.length === 0) break;
    } catch (error) {
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      lastError = error;
      attemptsLog.push({ attempt, error });
      console.warn(
        `[${now.format("YYYY-MM-DD")}] trigger=${trigger} mode=${mode} attempt=${attempt}/${attempts} failed: ${error.message || error}`,
      );
    }

    if (attempt < attempts) {
      await wait(retryDelayMs(retryWaitMs, attempt), signal);
    }
  }

  if (!evaluation) {
    throw lastError;
  }

  return {
    parsed: {
      entries: [...entriesById.values()].sort((left, right) =>
        left.sentAt.localeCompare(right.sentAt),
      ),
      scannedMessages,
      attempts: attemptsLog.length,
      successfulAttempts,
      attemptsLog,
    },
    evaluation,
  };
}

async function safeSendErrorAlert(config, stage, error) {
  if (!config.alerts.onErrors) {
    return;
  }
  try {
    await sendTelegramMessage(config, buildErrorAlert({ stage, error }));
  } catch (notifyError) {
    console.error("Failed to send Telegram error alert:", notifyError.message);
  }
}

async function runCheck(config, trigger = "manual", { signal } = {}) {
  const now = dayjs().tz(config.timezone);
  const targetDateLabel = now.format("YYYY-MM-DD");
  try {
    const { parsed, evaluation } = await collectImageAttendanceWithRetries(
      config,
      now,
      "checkout",
      trigger,
      { signal },
    );
    if (evaluation.alertUsers.length > 0) {
      await sendTelegramMessage(
        config,
        buildAttendanceAlert({
          targetDateLabel,
          cutoffLabel: config.checkIn.cutoffLabel,
          chatUrl: config.chatUrl,
          alertUsers: evaluation.alertUsers,
        }),
      );
    }
    console.log(
      `[${targetDateLabel}] trigger=${trigger} attempts=${parsed.attempts} scanned=${parsed.scannedMessages} matchedImages=${parsed.entries.length} ${formatStatusLine(evaluation.statuses)}`,
    );
    return { now, parsed, evaluation };
  } catch (error) {
    // An aborted run is reported by the scheduler; avoid a duplicate alert.
    if (!signal?.aborted) {
      await safeSendErrorAlert(config, "run_check", error);
    }
    throw error;
  }
}

async function runCheckInCheck(config, trigger = "manual", { signal } = {}) {
  const now = dayjs().tz(config.timezone);
  const targetDateLabel = now.format("YYYY-MM-DD");
  try {
    const { parsed, evaluation } = await collectImageAttendanceWithRetries(
      config,
      now,
      "checkin",
      trigger,
      { signal },
    );
    if (evaluation.alertUsers.length > 0) {
      await sendTelegramMessage(
        config,
        buildCheckInAttendanceAlert({
          targetDateLabel,
          checkTimeLabel: now.format("HH:mm"),
          chatUrl: config.chatUrl,
          alertUsers: evaluation.alertUsers,
        }),
      );
    }
    console.log(
      `[${targetDateLabel}] trigger=${trigger} checkin attempts=${parsed.attempts} scanned=${parsed.scannedMessages} matchedImages=${parsed.entries.length} ${formatStatusLine(evaluation.statuses)}`,
    );
    return { now, parsed, evaluation };
  } catch (error) {
    // An aborted run is reported by the scheduler; avoid a duplicate alert.
    if (!signal?.aborted) {
      await safeSendErrorAlert(config, "run_check_in", error);
    }
    throw error;
  }
}

module.exports = {
  collectImageAttendanceWithRetries,
  runCheckInCheck,
  runCheck,
  safeSendErrorAlert,
};
