const {
  collectChatMessages,
  ensureChatIsReady,
  fetchChatMessages,
  fillFirstVisibleInput,
  isGoogleCaptchaChallenge,
  mergeMessageSnapshots,
  oldestMessageTimestamp,
  waitForChatReady,
} = require("../src/chatClient");
const playwright = require("playwright-core");

describe("fillFirstVisibleInput", () => {
  test("waits for and fills the visible matching input", async () => {
    const fill = jest.fn();
    const waitFor = jest.fn();
    const first = jest.fn(() => ({ fill, waitFor }));
    const filter = jest.fn(() => ({ first }));
    const locator = jest.fn(() => ({ filter }));
    const page = { locator };

    await fillFirstVisibleInput(page, "input[type='password']", "secret", 1234);

    expect(locator).toHaveBeenCalledWith("input[type='password']");
    expect(filter).toHaveBeenCalledWith({ visible: true });
    expect(first).toHaveBeenCalled();
    expect(waitFor).toHaveBeenCalledWith({ state: "visible", timeout: 1234 });
    expect(fill).toHaveBeenCalledWith("secret");
  });
});

describe("isGoogleCaptchaChallenge", () => {
  test("detects Google CAPTCHA text", () => {
    expect(isGoogleCaptchaChallenge("輸入您聽到或看到的文字")).toBe(true);
    expect(isGoogleCaptchaChallenge("Enter the text you hear or see")).toBe(true);
    expect(isGoogleCaptchaChallenge("Password")).toBe(false);
  });
});

describe("mergeMessageSnapshots", () => {
  test("deduplicates by message id and preserves discovered metadata", () => {
    const target = new Map();
    mergeMessageSnapshots(target, {
      messages: [
        {
          id: "m1",
          senderEmail: "jeremy.j@spookyy.com",
          sentAt: "",
          hasUploadedImage: false,
        },
      ],
    });
    mergeMessageSnapshots(target, {
      messages: [
        {
          id: "m1",
          senderEmail: "",
          sentAt: "2026-08-11T01:25:00.000Z",
          hasUploadedImage: true,
        },
      ],
    });

    expect(Array.from(target.values())).toEqual([
      {
        id: "m1",
        senderEmail: "jeremy.j@spookyy.com",
        sentAt: "2026-08-11T01:25:00.000Z",
        hasUploadedImage: true,
      },
    ]);
  });
});

describe("oldestMessageTimestamp", () => {
  test("returns the earliest valid message timestamp", () => {
    expect(
      oldestMessageTimestamp([
        { sentAt: "2026-08-14T01:00:00.000Z" },
        { sentAt: "" },
        { sentAt: "2026-08-13T22:00:00.000Z" },
      ]),
    ).toBe(Date.parse("2026-08-13T22:00:00.000Z"));
  });
});

describe("collectChatMessages", () => {
  test("keeps messages from each viewport while scrolling toward older rows", async () => {
    const page = {
      evaluate: jest
        .fn()
        .mockResolvedValueOnce({
          containerCount: 1,
          mainTextLength: 20,
          messages: [
            {
              id: "newer",
              senderEmail: "conner.ch@spookyy.com",
              sentAt: "2026-08-11T01:14:00.000Z",
              hasUploadedImage: true,
            },
          ],
        })
        .mockResolvedValueOnce({
          firstMessageId: "newer",
          moved: true,
          scrollHeight: 2000,
        })
        .mockResolvedValueOnce({
          containerCount: 1,
          mainTextLength: 20,
          messages: [
            {
              id: "older",
              senderEmail: "rosco.a@spookyy.com",
              sentAt: "2026-08-11T00:02:00.000Z",
              hasUploadedImage: true,
            },
          ],
        }),
      waitForFunction: jest.fn().mockResolvedValue(undefined),
      waitForTimeout: jest.fn().mockResolvedValue(undefined),
    };

    const messages = await collectChatMessages(
      page,
      {
        chat: {
          scrollRounds: 4,
          scrollWaitMs: 1,
          scrollLoadTimeoutMs: 5000,
        },
      },
      { oldestRequiredAt: "2026-08-11T00:02:00.000Z" },
    );

    expect(messages.map((message) => message.id)).toEqual(["newer", "older"]);
    expect(page.waitForTimeout).toHaveBeenCalledTimes(1);
  });

  test("stops after collecting a message at the required time", async () => {
    const page = {
      evaluate: jest.fn().mockResolvedValue({
        containerCount: 1,
        mainTextLength: 20,
        messages: [
          {
            id: "at-boundary",
            senderEmail: "jeremy.j@spookyy.com",
            sentAt: "2026-08-13T22:00:00.000Z",
            hasUploadedImage: true,
          },
        ],
      }),
      waitForTimeout: jest.fn(),
    };

    const messages = await collectChatMessages(
      page,
      { chat: { scrollRounds: 1, scrollWaitMs: 1 } },
      { oldestRequiredAt: "2026-08-13T22:00:00.000Z" },
    );

    expect(messages.map((message) => message.id)).toEqual(["at-boundary"]);
    expect(page.evaluate).toHaveBeenCalledTimes(1);
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });

  test("fails when reaching scrollTop zero does not load an older batch", async () => {
    const page = {
      evaluate: jest
        .fn()
        .mockResolvedValueOnce({
          containerCount: 1,
          mainTextLength: 20,
          messages: [
            {
              id: "room-start",
              senderEmail: "jeremy.j@spookyy.com",
              sentAt: "2026-08-14T00:30:00.000Z",
              hasUploadedImage: false,
            },
          ],
        })
        .mockResolvedValueOnce({
          firstMessageId: "room-start",
          moved: false,
          scrollHeight: 1000,
        }),
      waitForFunction: jest.fn().mockRejectedValue(new Error("timeout")),
      waitForTimeout: jest.fn(),
    };

    await expect(
      collectChatMessages(
        page,
        {
          chat: {
            scrollRounds: 2,
            scrollWaitMs: 1,
            scrollLoadTimeoutMs: 5000,
          },
        },
        { oldestRequiredAt: "2026-08-13T22:00:00.000Z" },
      ),
    ).rejects.toMatchObject({ code: "CHAT_SCROLL_INCOMPLETE" });

    expect(page.waitForFunction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ firstMessageId: "room-start" }),
      { timeout: 5000 },
    );
  });

  test("fails when the required time is not reached within the scroll limit", async () => {
    const snapshot = {
      containerCount: 1,
      mainTextLength: 20,
      messages: [
        {
          id: "too-new",
          senderEmail: "jeremy.j@spookyy.com",
          sentAt: "2026-08-14T00:30:00.000Z",
          hasUploadedImage: false,
        },
      ],
    };
    const page = {
      evaluate: jest
        .fn()
        .mockResolvedValueOnce(snapshot)
        .mockResolvedValueOnce({
          firstMessageId: "too-new",
          moved: true,
          scrollHeight: 2000,
        })
        .mockResolvedValueOnce(snapshot),
      waitForFunction: jest.fn().mockResolvedValue(undefined),
      waitForTimeout: jest.fn().mockResolvedValue(undefined),
    };

    await expect(
      collectChatMessages(
        page,
        {
          chat: {
            scrollRounds: 2,
            scrollWaitMs: 1,
            scrollLoadTimeoutMs: 5000,
          },
        },
        { oldestRequiredAt: "2026-08-13T22:00:00.000Z" },
      ),
    ).rejects.toMatchObject({ code: "CHAT_SCROLL_INCOMPLETE" });
  });

  test("fails a complete time range when no image attachments were loaded", async () => {
    const page = {
      evaluate: jest.fn().mockResolvedValue({
        containerCount: 1,
        mainTextLength: 20,
        messages: [
          {
            id: "text-only",
            senderEmail: "jeremy.j@spookyy.com",
            sentAt: "2026-08-13T22:00:00.000Z",
            hasUploadedImage: false,
          },
        ],
      }),
    };

    await expect(
      collectChatMessages(
        page,
        { chat: { scrollRounds: 1 } },
        {
          oldestRequiredAt: "2026-08-13T22:00:00.000Z",
          requireUploadedImage: true,
        },
      ),
    ).rejects.toMatchObject({ code: "CHAT_ATTACHMENT_LOAD_INCOMPLETE" });
  });

  test("scrolls and waits for attachments before accepting a complete time range", async () => {
    const textOnlySnapshot = {
      containerCount: 1,
      mainTextLength: 20,
      messages: [
        {
          id: "attendance",
          senderEmail: "jeremy.j@spookyy.com",
          sentAt: "2026-08-13T22:00:00.000Z",
          hasUploadedImage: false,
        },
      ],
    };
    const page = {
      evaluate: jest
        .fn()
        .mockResolvedValueOnce(textOnlySnapshot)
        .mockResolvedValueOnce({
          firstMessageId: "attendance",
          moved: true,
          scrollHeight: 2000,
        })
        .mockResolvedValueOnce({
          ...textOnlySnapshot,
          messages: [
            {
              ...textOnlySnapshot.messages[0],
              hasUploadedImage: true,
            },
          ],
        }),
      waitForFunction: jest.fn().mockResolvedValue(undefined),
      waitForTimeout: jest.fn().mockResolvedValue(undefined),
    };

    const messages = await collectChatMessages(
      page,
      {
        chat: {
          scrollRounds: 1,
          scrollWaitMs: 1,
          attachmentLoadTimeoutMs: 5000,
        },
      },
      {
        oldestRequiredAt: "2026-08-13T22:00:00.000Z",
        requireUploadedImage: true,
      },
    );

    expect(messages).toEqual([
      expect.objectContaining({ id: "attendance", hasUploadedImage: true }),
    ]);
    expect(page.waitForFunction).toHaveBeenCalledWith(
      expect.any(Function),
      undefined,
      { timeout: 5000 },
    );
  });
});

describe("Google Chat recovery", () => {
  test("accepts readiness that appears at the timeout boundary", async () => {
    const page = {
      waitForFunction: jest.fn().mockRejectedValue(new Error("timeout")),
      evaluate: jest.fn().mockResolvedValue(true),
    };

    await expect(waitForChatReady(page, 45000)).resolves.toBeUndefined();
  });

  test("reloads once and rescans when attachment hydration times out", async () => {
    const textOnlySnapshot = {
      containerCount: 1,
      mainTextLength: 20,
      messages: [
        {
          id: "attendance",
          senderEmail: "jeremy.j@spookyy.com",
          sentAt: "2026-08-13T22:00:00.000Z",
          hasUploadedImage: false,
        },
      ],
    };
    const hydratedSnapshot = {
      ...textOnlySnapshot,
      messages: [
        {
          ...textOnlySnapshot.messages[0],
          hasUploadedImage: true,
        },
      ],
    };
    const page = {
      goto: jest.fn().mockResolvedValue(undefined),
      waitForLoadState: jest.fn().mockResolvedValue(undefined),
      url: jest.fn().mockReturnValue("https://chat.google.com/example"),
      waitForFunction: jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("attachment timeout"))
        .mockResolvedValueOnce(undefined),
      evaluate: jest
        .fn()
        .mockResolvedValueOnce(textOnlySnapshot)
        .mockResolvedValueOnce({
          firstMessageId: "attendance",
          moved: true,
          scrollHeight: 2000,
        })
        .mockResolvedValueOnce(hydratedSnapshot),
      reload: jest.fn().mockResolvedValue(undefined),
      waitForTimeout: jest.fn().mockResolvedValue(undefined),
    };
    const context = {
      newPage: jest.fn().mockResolvedValue(page),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const browser = {
      newContext: jest.fn().mockResolvedValue(context),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const launch = jest
      .spyOn(playwright.chromium, "launch")
      .mockResolvedValue(browser);
    const config = {
      sessionPath: require.resolve("../package.json"),
      timezone: "Asia/Taipei",
      chatUrl: "https://chat.google.com/example",
      browser: { type: "chromium", headless: true },
      auth: { autoLoginEnabled: false },
      chat: {
        loadTimeoutMs: 45000,
        scrollRounds: 1,
        scrollWaitMs: 1,
        scrollLoadTimeoutMs: 5000,
        attachmentLoadTimeoutMs: 5000,
      },
    };

    await expect(
      fetchChatMessages(config, {
        oldestRequiredAt: "2026-08-13T22:00:00.000Z",
        requireUploadedImage: true,
      }),
    ).resolves.toEqual([
      expect.objectContaining({ id: "attendance", hasUploadedImage: true }),
    ]);

    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalled();
    launch.mockRestore();
  });
});

describe("ensureChatIsReady", () => {
  const config = {
    chatUrl: "https://chat.google.com/example",
    auth: { autoLoginEnabled: false },
    chat: { loadTimeoutMs: 45000 },
  };

  function timeoutError() {
    return Object.assign(new Error("Timeout 45000ms exceeded."), {
      name: "TimeoutError",
    });
  }

  test("returns as soon as the message list is ready without waiting for networkidle", async () => {
    const page = {
      goto: jest.fn().mockResolvedValue(undefined),
      waitForLoadState: jest.fn(),
      waitForFunction: jest.fn().mockResolvedValue(undefined),
      url: jest.fn().mockReturnValue("https://chat.google.com/example"),
    };

    await expect(ensureChatIsReady(page, config)).resolves.toBeUndefined();

    expect(page.waitForLoadState).not.toHaveBeenCalled();
    expect(page.waitForFunction).toHaveBeenCalledTimes(1);
  });

  test("reports login required when the page lands on Google sign-in", async () => {
    const page = {
      goto: jest.fn().mockResolvedValue(undefined),
      waitForFunction: jest.fn().mockResolvedValue(undefined),
      url: jest.fn().mockReturnValue("https://accounts.google.com/signin"),
    };

    await expect(ensureChatIsReady(page, config)).rejects.toMatchObject({
      code: "LOGIN_REQUIRED",
    });
  });

  test("throws CHAT_READY_TIMEOUT after one wait instead of waiting twice", async () => {
    const page = {
      goto: jest.fn().mockResolvedValue(undefined),
      waitForFunction: jest.fn().mockRejectedValue(timeoutError()),
      evaluate: jest.fn().mockResolvedValue(false),
      url: jest.fn().mockReturnValue("https://chat.google.com/example"),
    };

    await expect(ensureChatIsReady(page, config)).rejects.toMatchObject({
      code: "CHAT_READY_TIMEOUT",
    });
    expect(page.waitForFunction).toHaveBeenCalledTimes(1);
  });

  test("propagates non-timeout errors such as a closed browser", async () => {
    const closedError = new Error("Target page, context or browser has been closed");
    const page = {
      goto: jest.fn().mockResolvedValue(undefined),
      waitForFunction: jest.fn().mockRejectedValue(closedError),
      url: jest.fn().mockReturnValue("https://chat.google.com/example"),
    };

    await expect(ensureChatIsReady(page, config)).rejects.toBe(closedError);
  });
});

describe("fetchChatMessages abort", () => {
  test("closes the browser on abort and rejects with the abort reason", async () => {
    let rejectGoto;
    const page = {
      goto: jest.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectGoto = reject;
          }),
      ),
    };
    const context = {
      newPage: jest.fn().mockResolvedValue(page),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const browser = {
      newContext: jest.fn().mockResolvedValue(context),
      close: jest.fn(async () => {
        rejectGoto?.(new Error("Target page, context or browser has been closed"));
      }),
    };
    const launch = jest
      .spyOn(playwright.chromium, "launch")
      .mockResolvedValue(browser);
    const controller = new AbortController();
    const reason = Object.assign(new Error("check timed out"), {
      code: "CHECK_TIMEOUT",
    });
    const config = {
      sessionPath: require.resolve("../package.json"),
      timezone: "Asia/Taipei",
      chatUrl: "https://chat.google.com/example",
      browser: { type: "chromium", headless: true },
      auth: { autoLoginEnabled: false },
      chat: { loadTimeoutMs: 45000 },
    };

    const result = fetchChatMessages(config, { signal: controller.signal });
    await new Promise((resolve) => setImmediate(resolve));
    expect(page.goto).toHaveBeenCalled();

    controller.abort(reason);

    await expect(result).rejects.toBe(reason);
    expect(browser.close).toHaveBeenCalled();
    expect(context.close).toHaveBeenCalled();
    launch.mockRestore();
  });

  test("does not launch a browser when already aborted", async () => {
    const launch = jest.spyOn(playwright.chromium, "launch");
    const controller = new AbortController();
    const reason = new Error("aborted");
    controller.abort(reason);

    await expect(
      fetchChatMessages({}, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(launch).not.toHaveBeenCalled();
    launch.mockRestore();
  });
});
