import * as core from "@actions/core";
import * as github from "@actions/github";
import { Octokit } from "@octokit/rest";
import { runWatchdog } from "../src/watchdog";

jest.mock("@actions/core");
jest.mock("@actions/github");
jest.mock("@octokit/rest");

const mockSetFailed = jest.fn();
const mockInfo = jest.fn();
const mockWarning = jest.fn();
const mockSummary = {
  addHeading: jest.fn().mockReturnThis(),
  addRaw: jest.fn().mockReturnThis(),
  addBreak: jest.fn().mockReturnThis(),
  write: jest.fn().mockResolvedValue(undefined),
};
(core.setFailed as jest.Mock) = mockSetFailed;
(core.info as jest.Mock) = mockInfo;
(core.warning as jest.Mock) = mockWarning;
(core.summary as any) = mockSummary;

const mockGetInput = jest.fn();
(core.getInput as jest.Mock) = mockGetInput;

const mockContext = {
  repo: { owner: "owner", repo: "repo" },
  runId: 123,
};
(github.context as any) = mockContext;

const mockListJobsForWorkflowRun = jest.fn();
const mockCancelWorkflowRun = jest.fn();
const mockRequest = jest.fn();

(Octokit as any).mockImplementation(() => ({
  rest: {
    actions: {
      listJobsForWorkflowRun: mockListJobsForWorkflowRun,
      cancelWorkflowRun: mockCancelWorkflowRun,
    },
  },
  request: mockRequest,
}));

function setupInputs({
  githubToken = "token",
  jobName = "my-job",
  timeoutMinutes = "1",
} = {}) {
  mockGetInput.mockImplementation((name: string) => {
    if (name === "github_token") return githubToken;
    if (name === "job_name") return jobName;
    if (name === "timeout_minutes") return timeoutMinutes;
    return "";
  });
}

describe("runWatchdog", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("should handle job approved within timeout", async () => {
    jest.useFakeTimers();
    setupInputs();
    let pollCount = 0;
    mockListJobsForWorkflowRun.mockImplementation(() => {
      pollCount++;
      if (pollCount === 1) {
        return Promise.resolve({
          data: {
            jobs: [{ name: "my-job", status: "waiting", conclusion: null }],
          },
        });
      }
      return Promise.resolve({
        data: {
          jobs: [{ name: "my-job", status: "in_progress", conclusion: null }],
        },
      });
    });

    mockRequest.mockResolvedValue({
      data: [
        {
          state: "approved",
          environments: [
            { name: "cdktf-apply", created_at: "2024-01-01T00:00:00Z" },
          ],
          user: { login: "approver", html_url: "https://github.com/approver" },
        },
      ],
    });

    const watchdogPromise = runWatchdog();
    await Promise.resolve();
    jest.advanceTimersByTime(5000);
    await jest.runOnlyPendingTimersAsync();
    await Promise.resolve();
    jest.advanceTimersByTime(5000);
    await jest.runOnlyPendingTimersAsync();
    await watchdogPromise;
    jest.useRealTimers();

    expect(mockSummary.addHeading).toHaveBeenCalledWith("🐶 Watch Dog");
    expect(mockSummary.addRaw).toHaveBeenCalledWith(
      expect.stringContaining("Approved"),
      true
    );
    expect(mockSummary.write).toHaveBeenCalled();
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it("should timeout and cancel workflow if approval not given", async () => {
    jest.useFakeTimers();
    setupInputs({ timeoutMinutes: "0.001" }); // ~0.06 seconds
    mockListJobsForWorkflowRun.mockImplementation(() =>
      Promise.resolve({
        data: {
          jobs: [{ name: "my-job", status: "waiting", conclusion: null }],
        },
      })
    );

    const watchdogPromise = runWatchdog();
    await Promise.resolve();
    jest.advanceTimersByTime(5000);
    await jest.runOnlyPendingTimersAsync();
    await Promise.resolve();
    jest.advanceTimersByTime(5000);
    await jest.runOnlyPendingTimersAsync();
    await watchdogPromise;
    jest.useRealTimers();

    expect(mockCancelWorkflowRun).toHaveBeenCalled();
    expect(mockSummary.addRaw).toHaveBeenCalledWith(
      expect.stringContaining("Timed Out"),
      true
    );
    expect(mockSetFailed).not.toHaveBeenCalled();
  });

  it("should fail if job not found", async () => {
    jest.useFakeTimers();
    setupInputs({ timeoutMinutes: "0.001" });
    mockListJobsForWorkflowRun.mockResolvedValue({
      data: {
        jobs: [{ name: "other-job", status: "waiting", conclusion: null }],
      },
    });

    const watchdogPromise = runWatchdog();
    await Promise.resolve();
    jest.advanceTimersByTime(5000);
    await jest.runOnlyPendingTimersAsync();
    await watchdogPromise;
    jest.useRealTimers();

    expect(mockSummary.addRaw).toHaveBeenCalledWith(
      expect.stringContaining("Error"),
      true
    );
    expect(mockSetFailed).toHaveBeenCalledWith(
      expect.stringContaining('Could not find job "my-job"')
    );
  });

  it("should fail if job finishes without approval", async () => {
    setupInputs();
    jest.useFakeTimers();
    setupInputs({ timeoutMinutes: "0.001" });
    mockListJobsForWorkflowRun.mockResolvedValue({
      data: {
        jobs: [{ name: "my-job", status: "completed", conclusion: "failure" }],
      },
    });

    const watchdogPromise = runWatchdog();
    await Promise.resolve();
    jest.advanceTimersByTime(5000);
    await jest.runOnlyPendingTimersAsync();
    await watchdogPromise;
    jest.useRealTimers();

    expect(mockSummary.addRaw).toHaveBeenCalledWith(
      expect.stringContaining("Error"),
      true
    );
    expect(mockSetFailed).toHaveBeenCalledWith(
      expect.stringContaining("did not reach approval state")
    );
  });

  it("should handle error thrown in main loop", async () => {
    jest.useFakeTimers();
    setupInputs();
    mockListJobsForWorkflowRun.mockRejectedValue(new Error("API error"));

    const watchdogPromise = runWatchdog();
    await Promise.resolve();
    jest.advanceTimersByTime(5000);
    await jest.runOnlyPendingTimersAsync();
    await watchdogPromise;
    jest.useRealTimers();

    expect(mockSummary.addRaw).toHaveBeenCalledWith(
      expect.stringContaining("API error"),
      true
    );
    expect(mockSetFailed).toHaveBeenCalledWith("API error");
  });
});
