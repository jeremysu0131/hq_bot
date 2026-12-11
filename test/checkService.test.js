jest.mock("../src/chatClient", () => ({
  fetchChatMessages: jest.fn(),
}));

jest.mock("../src/notifier/telegram", () => {
  const actual = jest.requireActual("../src/notifier/telegram");
  return {
    ...actual,
    sendTelegramMessage: jest.fn(),
  };
});

const { fetchChatMessages } = require("../src/chatClient");
const { sendTelegramMessage } = require("../src/notifier/telegram");
const { runCheck, runCheckInCheck } = require("../src/checkService");

const watchUsers = [
  {
    name: "jeremy.j@spookyy.com",
    email: "jeremy.j@spookyy.com",
    token: "jeremy.j@spookyy.com",
    mentionTag: "@JSanXiao",
  },
  {
    name: "conner.ch@spookyy.com",
    email: "conner.ch@spookyy.com",
    token: "conner.ch@spookyy.com",
    mentionTag: "@Eason_Chung",
  },
];

function buildConfig() {
  return {
    timezone: "Asia/Taipei",
    watchUsers,
    chatUrl: "https://chat.google.com/example",
    check: { attempts: 3, retryWaitMs: 0 },
    checkIn: { cutoffLabel: "09:30", cutoffMinutes: 570 },
    alerts: {
      onErrors: true,
      telegramToken: "token",
      telegramChatId: "chat",
    },
  };
}

function image(id, senderEmail, taipeiTime) {
  return {
    id,
    senderEmail,
    sentAt: `2026-08-11T${taipeiTime}:00+08:00`,
    hasUploadedImage: true,
  };
}

describe("image check service", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    sendTelegramMessage.mockResolvedValue({ sent: true });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test("retries unresolved checkout scans and alerts with email and tag", async () => {
    jest.setSystemTime(new Date("2026-08-11T11:00:00.000Z"));
    const snapshot = [
      image("j-in", "jeremy.j@spookyy.com", "09:20"),
      image("j-out", "jeremy.j@spookyy.com", "18:30"),
      image("c-in", "conner.ch@spookyy.com", "09:25"),
    ];
    fetchChatMessages.mockResolvedValue(snapshot);

    const result = await runCheck(buildConfig(), "test");

    expect(fetchChatMessages).toHaveBeenCalledTimes(3);
    expect(fetchChatMessages).toHaveBeenCalledWith(
      expect.any(Object),
      {
        oldestRequiredAt: "2026-08-10T22:00:00.000Z",
        requireUploadedImage: true,
      },
    );
    expect(result.evaluation.alertUsers.map((item) => item.userName)).toEqual([
      "conner.ch@spookyy.com",
    ]);
    expect(sendTelegramMessage).toHaveBeenCalledTimes(1);
    expect(sendTelegramMessage.mock.calls[0][1]).toContain(
      "conner.ch@spookyy.com @Eason_Chung",
    );
  });

  test("uses the first complete scan when users have no check-in image", async () => {
    jest.setSystemTime(new Date("2026-08-11T12:00:00.000Z"));
    fetchChatMessages.mockResolvedValue([
      image("j-in", "jeremy.j@spookyy.com", "09:30"),
      image("j-out", "jeremy.j@spookyy.com", "09:31"),
    ]);

    const result = await runCheck(buildConfig(), "test");

    expect(fetchChatMessages).toHaveBeenCalledTimes(1);
    expect(result.evaluation.alertUsers).toHaveLength(0);
    expect(result.evaluation.skippedUsers.map((item) => item.userName)).toEqual([
      "conner.ch@spookyy.com",
    ]);
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });

  test("alerts users still missing an image at the morning check", async () => {
    jest.setSystemTime(new Date("2026-08-11T01:28:00.000Z"));
    fetchChatMessages.mockResolvedValue([
      image("j-in", "jeremy.j@spookyy.com", "09:25"),
    ]);

    const result = await runCheckInCheck(buildConfig(), "test");

    expect(fetchChatMessages).toHaveBeenCalledTimes(3);
    expect(fetchChatMessages).toHaveBeenCalledWith(
      expect.any(Object),
      {
        oldestRequiredAt: "2026-08-10T22:00:00.000Z",
        requireUploadedImage: true,
      },
    );
    expect(result.evaluation.alertUsers.map((item) => item.userName)).toEqual([
      "conner.ch@spookyy.com",
    ]);
    expect(sendTelegramMessage.mock.calls[0][1]).toContain("截至 09:28");
  });

  test("combines images from partial scans before alerting", async () => {
    jest.setSystemTime(new Date("2026-08-11T01:28:00.000Z"));
    const first = image("j-in", watchUsers[0].email, "09:25");
    fetchChatMessages
      .mockResolvedValueOnce([first, first])
      .mockResolvedValueOnce([image("c-in", watchUsers[1].email, "09:27")]);

    const result = await runCheckInCheck(buildConfig(), "test");
    expect(fetchChatMessages).toHaveBeenCalledTimes(2);
    expect(result.parsed.entries.map((entry) => entry.id)).toEqual(["j-in", "c-in"]);
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });

  test("continues retrying after a Google Chat read failure", async () => {
    jest.setSystemTime(new Date("2026-08-11T01:28:00.000Z"));
    fetchChatMessages.mockRejectedValueOnce(new Error("chat read failed"));
    fetchChatMessages.mockResolvedValueOnce([
      image("j-in", "jeremy.j@spookyy.com", "09:25"),
      image("c-in", "conner.ch@spookyy.com", "09:27"),
    ]);

    const result = await runCheckInCheck(buildConfig(), "test");

    expect(fetchChatMessages).toHaveBeenCalledTimes(2);
    expect(result.parsed.successfulAttempts).toBe(1);
    expect(result.evaluation.alertUsers).toHaveLength(0);
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });

  test("sends only an error alert when all scans are incomplete", async () => {
    jest.setSystemTime(new Date("2026-08-11T01:28:00.000Z"));
    const error = Object.assign(new Error("scroll incomplete"), {
      code: "CHAT_SCROLL_INCOMPLETE",
    });
    fetchChatMessages.mockRejectedValue(error);

    await expect(runCheckInCheck(buildConfig(), "test")).rejects.toBe(error);

    expect(fetchChatMessages).toHaveBeenCalledTimes(3);
    expect(sendTelegramMessage).toHaveBeenCalledTimes(1);
    expect(sendTelegramMessage.mock.calls[0][1]).toContain("系統告警");
    expect(sendTelegramMessage.mock.calls[0][1]).not.toContain(
      "上班沒打卡提醒",
    );
  });

  test("retains partial attendance when other scans fail", async () => {
    jest.setSystemTime(new Date("2026-08-11T01:28:00.000Z"));
    fetchChatMessages
      .mockRejectedValue(new Error("page readiness failed"))
      .mockRejectedValueOnce(new Error("page readiness failed"))
      .mockResolvedValueOnce([
        image("j-in", "jeremy.j@spookyy.com", "09:25"),
      ]);

    const result = await runCheckInCheck(buildConfig(), "test");

    expect(fetchChatMessages).toHaveBeenCalledTimes(3);
    expect(result.parsed.successfulAttempts).toBe(1);
    expect(result.evaluation.alertUsers.map((item) => item.userName)).toEqual([
      "conner.ch@spookyy.com",
    ]);
    expect(sendTelegramMessage).toHaveBeenCalledTimes(1);
    expect(sendTelegramMessage.mock.calls[0][1]).toContain(
      "上班沒打卡提醒",
    );
    expect(sendTelegramMessage.mock.calls[0][1]).not.toContain("系統告警");
  });

  test("backs off exponentially between failed scans", async () => {
    jest.setSystemTime(new Date("2026-08-11T01:28:00.000Z"));
    fetchChatMessages.mockRejectedValue(new Error("page.goto timeout"));
    const config = {
      ...buildConfig(),
      check: { attempts: 3, retryWaitMs: 10000 },
    };

    const result = runCheckInCheck(config, "test");
    const assertion = expect(result).rejects.toThrow("page.goto timeout");

    await jest.advanceTimersByTimeAsync(0);
    expect(fetchChatMessages).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(9999);
    expect(fetchChatMessages).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(fetchChatMessages).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(19999);
    expect(fetchChatMessages).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(fetchChatMessages).toHaveBeenCalledTimes(3);

    await assertion;
  });

  test("stops retrying on abort and leaves the alert to the scheduler", async () => {
    jest.setSystemTime(new Date("2026-08-11T01:28:00.000Z"));
    const controller = new AbortController();
    const timeoutError = Object.assign(new Error("check timed out"), {
      code: "CHECK_TIMEOUT",
    });
    fetchChatMessages.mockRejectedValue(new Error("page.goto timeout"));
    const config = {
      ...buildConfig(),
      check: { attempts: 3, retryWaitMs: 10000 },
    };

    const result = runCheckInCheck(config, "scheduler", {
      signal: controller.signal,
    });
    const assertion = expect(result).rejects.toBe(timeoutError);

    await jest.advanceTimersByTimeAsync(0);
    expect(fetchChatMessages).toHaveBeenCalledTimes(1);
    expect(fetchChatMessages.mock.calls[0][1].signal).toBe(controller.signal);

    controller.abort(timeoutError);
    await assertion;

    await jest.advanceTimersByTimeAsync(60000);
    expect(fetchChatMessages).toHaveBeenCalledTimes(1);
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });
});
