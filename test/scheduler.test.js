jest.mock("node-cron", () => ({
  schedule: jest.fn((expr, callback, options) => ({
    expr,
    callback,
    options,
  })),
}));

jest.mock("../src/checkService", () => ({
  runCheck: jest.fn(),
  runCheckInCheck: jest.fn(),
  safeSendErrorAlert: jest.fn(),
}));

const cron = require("node-cron");
const {
  runCheck,
  runCheckInCheck,
  safeSendErrorAlert,
} = require("../src/checkService");
const { getRunTimeoutMs, startScheduler } = require("../src/scheduler");

function buildConfig() {
  return {
    timezone: "Asia/Taipei",
    checkInCronExpressions: ["25 9 * * 1-5", "28 9 * * 1-5"],
    cronExpressions: [
      "0 19 * * 1-5",
      "30 19 * * 1-5",
      "0 20 * * 1-5",
    ],
    check: {
      runTimeoutMs: 1000,
    },
    alerts: {
      onErrors: true,
    },
  };
}

function flushPromises() {
  return Promise.resolve();
}

describe("startScheduler", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test("aborts a timed-out check and releases the lock once it stops", async () => {
    let receivedSignal;
    runCheckInCheck.mockImplementation(
      (_config, _trigger, { signal }) =>
        new Promise((_resolve, reject) => {
          receivedSignal = signal;
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    runCheck.mockResolvedValue({ ok: true });

    const tasks = startScheduler(buildConfig());

    const stuckRun = tasks[0].callback();
    await flushPromises();
    expect(runCheckInCheck).toHaveBeenCalledWith(
      expect.any(Object),
      "scheduler",
      { signal: expect.any(AbortSignal) },
    );

    await tasks[2].callback();
    expect(runCheck).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      "Skip check-out tick: previous check is still running.",
    );

    await jest.advanceTimersByTimeAsync(1000);
    await stuckRun;

    expect(receivedSignal.aborted).toBe(true);
    expect(receivedSignal.reason.code).toBe("CHECK_TIMEOUT");

    await tasks[2].callback();

    expect(runCheck).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      "Scheduled check-in check failed:",
      "Scheduled check-in check exceeded 1000ms and was aborted.",
    );
    expect(safeSendErrorAlert).toHaveBeenCalledTimes(1);
  });

  test("keeps the lock during the abort grace period for a check that ignores abort", async () => {
    runCheckInCheck.mockReturnValue(new Promise(() => {}));
    runCheck.mockResolvedValue({ ok: true });

    const tasks = startScheduler(buildConfig());

    const stuckRun = tasks[0].callback();
    await jest.advanceTimersByTimeAsync(1000);

    await tasks[2].callback();
    expect(runCheck).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(30000);
    await stuckRun;

    expect(console.warn).toHaveBeenCalledWith(
      "Scheduled check-in check did not stop within 30000ms after abort; releasing the scheduler lock.",
    );

    await tasks[2].callback();
    expect(runCheck).toHaveBeenCalledTimes(1);
    expect(safeSendErrorAlert).toHaveBeenCalledTimes(1);
  });

  test("uses default run timeout when config does not override it", () => {
    expect(getRunTimeoutMs({})).toBe(600000);
  });

  test("schedules check-in and check-out tasks with configured timezone", () => {
    const tasks = startScheduler(buildConfig());

    expect(tasks).toHaveLength(5);
    expect(cron.schedule).toHaveBeenNthCalledWith(
      1,
      "25 9 * * 1-5",
      expect.any(Function),
      { timezone: "Asia/Taipei" },
    );
    expect(cron.schedule).toHaveBeenNthCalledWith(
      2,
      "28 9 * * 1-5",
      expect.any(Function),
      { timezone: "Asia/Taipei" },
    );
    expect(cron.schedule).toHaveBeenNthCalledWith(
      3,
      "0 19 * * 1-5",
      expect.any(Function),
      { timezone: "Asia/Taipei" },
    );
    expect(cron.schedule).toHaveBeenNthCalledWith(
      4,
      "30 19 * * 1-5",
      expect.any(Function),
      { timezone: "Asia/Taipei" },
    );
    expect(cron.schedule).toHaveBeenNthCalledWith(
      5,
      "0 20 * * 1-5",
      expect.any(Function),
      { timezone: "Asia/Taipei" },
    );
  });
});
