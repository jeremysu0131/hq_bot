const fs = require("fs");
const path = require("path");
const cron = require("node-cron");
const dotenv = require("dotenv");
const { AppError } = require("./errors");
const { normalizeNameToken } = require("./utils/text");
const { parseCutoff } = require("./utils/time");

dotenv.config();

function parseBoolean(value, defaultValue) {
  if (value === undefined) {
    return defaultValue;
  }

  return ["1", "true", "yes", "y", "on"].includes(String(value).toLowerCase());
}

function parseInteger(name, value, defaultValue, { min, max }) {
  const parsed = value === undefined ? defaultValue : Number(value);

  if (!Number.isInteger(parsed)) {
    throw new AppError("CONFIG_INVALID", `${name} must be an integer`);
  }

  if (parsed < min || parsed > max) {
    throw new AppError(
      "CONFIG_INVALID",
      `${name} must be between ${min} and ${max}`,
    );
  }

  return parsed;
}

function parseBrowserType(value) {
  const normalized = String(value || "chromium")
    .trim()
    .toLowerCase();
  const supported = new Set(["chromium", "firefox", "webkit"]);

  if (!supported.has(normalized)) {
    throw new AppError(
      "CONFIG_INVALID",
      "BROWSER_TYPE must be one of: chromium, firefox, webkit",
    );
  }

  return normalized;
}

function normalizeMentionTag(input) {
  const value = String(input || "").trim();
  if (!value) {
    return "";
  }

  return value.startsWith("@") ? value : `@${value}`;
}

function parseWatchUsers(value) {
  const source = String(
    value ||
      `jeremy.j@spookyy.com, @JSanXiao
conner.ch@spookyy.com, @Eason_Chung
ichih.h@spookyy.com, @IchihBackend
rosco.a@spookyy.com, @rosco_07
shane.x@spookyy.com, @shane_hsien
richard.lx@spookyy.com, @richardl0_0`,
  )
    .replace(/\r/g, "")
    .trim();
  const isMultiLine = source.includes("\n");
  const records = isMultiLine
    ? source
        .split("\n")
        .map((item) => item.trim())
        .filter(Boolean)
    : source
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);

  const seen = new Set();
  const users = [];

  for (const record of records) {
    let name = record;
    let mentionTag = "";

    // Multiline format supports: "Display Name, @telegram_username"
    if (isMultiLine) {
      const match = record.match(/^(.*?)(?:\s*,\s*(@?\S+))?$/);
      if (match) {
        name = (match[1] || "").trim();
        mentionTag = normalizeMentionTag(match[2] || "");
      }
    }

    const email = name.trim().toLowerCase();
    const token = email.includes("@") ? email : normalizeNameToken(name);
    if (!token || seen.has(token)) {
      continue;
    }

    seen.add(token);
    users.push({
      name: email.includes("@") ? email : name,
      email: email.includes("@") ? email : "",
      token,
      mentionTag,
    });
  }

  return users;
}

function ensureRuntimePaths(config) {
  fs.mkdirSync(path.dirname(config.sessionPath), { recursive: true });
  fs.mkdirSync(config.logDir, { recursive: true });
}

function resolveBrowserExecutablePath(rawValue) {
  const configuredPath = String(rawValue || "").trim();

  if (configuredPath) {
    return path.isAbsolute(configuredPath)
      ? configuredPath
      : path.resolve(process.cwd(), configuredPath);
  }

  // In containers we prefer system-installed Chromium instead of Playwright cache.
  const fallbacks = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];

  for (const fallback of fallbacks) {
    if (fs.existsSync(fallback)) {
      return fallback;
    }
  }

  return undefined;
}

function loadConfig(mode) {
  const selectedMode = mode || "start";
  const chatUrl = process.env.GOOGLE_CHAT_URL;
  const timezone = process.env.TZ || "Asia/Taipei";
  const cronRaw =
    process.env.CHECK_CRON || "0 19 * * 1-5,30 19 * * 1-5,0 20 * * 1-5";
  const cronExpressions = cronRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const checkInCronRaw =
    process.env.CHECKIN_CRON || "25 9 * * 1-5,28 9 * * 1-5";
  const checkInCronExpressions = checkInCronRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const checkInCutoffLabel = process.env.CHECKIN_CUTOFF || "09:30";
  const googleEmail = (process.env.GOOGLE_EMAIL || "").trim();
  const googlePassword = process.env.GOOGLE_PASSWORD || "";
  const browserExecutablePath = resolveBrowserExecutablePath(
    process.env.BROWSER_EXECUTABLE_PATH,
  );
  const checkInCutoffMinutes = parseCutoff(checkInCutoffLabel);

  if (checkInCutoffMinutes === null) {
    throw new AppError(
      "CONFIG_INVALID",
      "CHECKIN_CUTOFF must use HH:mm format",
    );
  }

  if (selectedMode === "start") {
    if (cronExpressions.length === 0) {
      throw new AppError("CONFIG_INVALID", "CHECK_CRON must not be empty");
    }

    if (checkInCronExpressions.length === 0) {
      throw new AppError("CONFIG_INVALID", "CHECKIN_CRON must not be empty");
    }

    for (const expr of cronExpressions) {
      if (!cron.validate(expr)) {
        throw new AppError(
          "CONFIG_INVALID",
          `CHECK_CRON expression is invalid: "${expr}"`,
        );
      }
    }

    for (const expr of checkInCronExpressions) {
      if (!cron.validate(expr)) {
        throw new AppError(
          "CONFIG_INVALID",
          `CHECKIN_CRON expression is invalid: "${expr}"`,
        );
      }
    }
  }

  if (!chatUrl) {
    throw new AppError("CONFIG_MISSING", "GOOGLE_CHAT_URL is required");
  }

  if ((googleEmail && !googlePassword) || (!googleEmail && googlePassword)) {
    throw new AppError(
      "CONFIG_INVALID",
      "GOOGLE_EMAIL and GOOGLE_PASSWORD must be set together",
    );
  }

  const watchUsers = parseWatchUsers(process.env.WATCH_USERS);
  if (selectedMode !== "auth" && watchUsers.length === 0) {
    throw new AppError(
      "CONFIG_MISSING",
      "WATCH_USERS must contain at least one name",
    );
  }
  if (
    selectedMode !== "auth" &&
    watchUsers.some((user) => !user.email)
  ) {
    throw new AppError(
      "CONFIG_INVALID",
      "WATCH_USERS entries must use an email address, optionally followed by a Telegram tag",
    );
  }

  const config = {
    mode: selectedMode,
    chatUrl,
    watchUsers,
    timezone,
    cronExpressions,
    checkInCronExpressions,
    sessionPath: path.resolve(
      process.cwd(),
      process.env.SESSION_PATH || "./state/google-session.json",
    ),
    logDir: path.resolve(process.cwd(), "./logs"),
    browser: {
      type: parseBrowserType(
        process.env.BROWSER_TYPE ||
          process.env.PLAYWRIGHT_BROWSER ||
          "chromium",
      ),
      headless: parseBoolean(
        process.env.BROWSER_HEADLESS ?? process.env.PLAYWRIGHT_HEADLESS,
        true,
      ),
      channel: (process.env.BROWSER_CHANNEL || "").trim() || undefined,
      executablePath: browserExecutablePath,
    },
    chat: {
      loadTimeoutMs: parseInteger(
        "CHAT_LOAD_TIMEOUT_MS",
        process.env.CHAT_LOAD_TIMEOUT_MS,
        45000,
        { min: 10000, max: 180000 },
      ),
      scrollRounds: parseInteger(
        "CHAT_SCROLL_ROUNDS",
        process.env.CHAT_SCROLL_ROUNDS,
        24,
        {
          min: 1,
          max: 120,
        },
      ),
      scrollWaitMs: parseInteger(
        "CHAT_SCROLL_WAIT_MS",
        process.env.CHAT_SCROLL_WAIT_MS,
        450,
        {
          min: 100,
          max: 5000,
        },
      ),
      scrollLoadTimeoutMs: parseInteger(
        "CHAT_SCROLL_LOAD_TIMEOUT_MS",
        process.env.CHAT_SCROLL_LOAD_TIMEOUT_MS,
        60000,
        {
          min: 500,
          max: 180000,
        },
      ),
      attachmentLoadTimeoutMs: parseInteger(
        "CHAT_ATTACHMENT_LOAD_TIMEOUT_MS",
        process.env.CHAT_ATTACHMENT_LOAD_TIMEOUT_MS,
        60000,
        {
          min: 500,
          max: 180000,
        },
      ),
    },
    check: {
      attempts: parseInteger("CHECK_ATTEMPTS", process.env.CHECK_ATTEMPTS, 3, {
        min: 1,
        max: 10,
      }),
      retryWaitMs: parseInteger(
        "CHECK_RETRY_WAIT_MS",
        process.env.CHECK_RETRY_WAIT_MS,
        10000,
        {
          min: 0,
          max: 60000,
        },
      ),
      runTimeoutMs: parseInteger(
        "CHECK_RUN_TIMEOUT_MS",
        process.env.CHECK_RUN_TIMEOUT_MS,
        600000,
        {
          min: 60000,
          max: 3600000,
        },
      ),
    },
    checkIn: {
      cutoffLabel: checkInCutoffLabel,
      cutoffMinutes: checkInCutoffMinutes,
    },
    auth: {
      googleEmail,
      googlePassword,
      autoLoginEnabled: Boolean(googleEmail && googlePassword),
      postLoginWaitMs: parseInteger(
        "AUTO_LOGIN_POST_WAIT_MS",
        process.env.AUTO_LOGIN_POST_WAIT_MS,
        15000,
        {
          min: 3000,
          max: 60000,
        },
      ),
    },
    alerts: {
      onErrors: parseBoolean(process.env.ALERT_ON_ERRORS, true),
      telegramToken: process.env.TELEGRAM_BOT_TOKEN,
      telegramChatId: process.env.TELEGRAM_CHAT_ID,
    },
  };

  ensureRuntimePaths(config);
  return config;
}

module.exports = {
  loadConfig,
  parseWatchUsers,
};
