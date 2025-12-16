jest.mock("../src/watchdog", () => ({
  runWatchdog: jest.fn(),
}));

describe("action-watchdog index script", () => {
  let originalExit: typeof process.exit;
  let exitMock: jest.Mock;
  let errorMock: jest.SpyInstance;

  beforeEach(() => {
    jest.resetModules();
    exitMock = jest.fn();
    originalExit = process.exit;
    (process.exit as unknown as jest.Mock) = exitMock;
    errorMock = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    (process.exit as unknown as typeof process.exit) = originalExit;
    errorMock.mockRestore();
  });

  it("calls runWatchdog", () => {
    const runWatchdog = jest.requireMock("../src/watchdog")
      .runWatchdog as jest.Mock;
    runWatchdog.mockResolvedValue(undefined);

    require("../src/index");
    expect(runWatchdog).toHaveBeenCalled();
    expect(exitMock).not.toHaveBeenCalled();
    expect(errorMock).not.toHaveBeenCalled();
  });

  it("logs error and exits if runWatchdog throws", async () => {
    const runWatchdog = jest.requireMock("../src/watchdog")
      .runWatchdog as jest.Mock;
    runWatchdog.mockRejectedValue(new Error("fail"));

    await require("../src/index");
    expect(runWatchdog).toHaveBeenCalled();
    expect(errorMock).toHaveBeenCalledWith(expect.any(Error));
    expect(exitMock).toHaveBeenCalledWith(1);
  });
});
