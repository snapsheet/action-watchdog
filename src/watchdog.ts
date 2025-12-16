import * as core from "@actions/core";
import * as github from "@actions/github";
import { Octokit } from "@octokit/rest";

interface WatchdogInputs {
  githubToken: string;
  jobName: string;
  timeoutMinutes: number;
}

/**
 * Reads and parses action inputs from the workflow environment.
 * @returns {WatchdogInputs} The parsed inputs.
 */
function getInputs(): WatchdogInputs {
  return {
    githubToken: core.getInput("github_token", { required: true }),
    jobName: core.getInput("job_name", { required: true }),
    timeoutMinutes: parseInt(
      core.getInput("timeout_minutes", { required: true }),
      10
    ),
  };
}

/**
 * Finds the reviewer who approved the workflow run for a specific environment.
 * @param {Octokit} octokit - The authenticated Octokit instance.
 * @param {string} repo - The repository name.
 * @param {string} owner - The repository owner.
 * @param {number} runId - The workflow run ID.
 * @returns {Promise<{ login: string; url: string }>} The approver's login and URL, or empty strings if not found.
 */
async function findReviewer(
  octokit: Octokit,
  repo: string,
  owner: string,
  runId: number
): Promise<{ login: string; url: string }> {
  try {
    const approvalsResp = await octokit.request(
      "GET /repos/{owner}/{repo}/actions/runs/{run_id}/approvals",
      {
        owner,
        repo,
        run_id: runId,
      }
    );

    const approvals = approvalsResp.data
      .filter(
        (a) =>
          a.state === "approved" &&
          a.environments?.some((e) => e.name === "cdktf-apply")
      )
      .sort(
        (a, b) =>
          new Date(
            b.environments.find((e) => e.name === "cdktf-apply")?.created_at ??
              0
          ).getTime() -
          new Date(
            a.environments.find((e) => e.name === "cdktf-apply")?.created_at ??
              0
          ).getTime()
      );

    const latest = approvals[0];
    const approvedBy = latest?.user;

    return { login: approvedBy.login, url: approvedBy.html_url };
  } catch (err) {
    core.info(`⚠️ Could not fetch approver info: ${(err as Error).message}`);
  }
  return { login: "", url: "" };
}

/**
 * Adds a summary to the workflow run based on the approval status.
 * @param {"approved" | "timeout" | "error"} status - The result status.
 * @param {string} jobName - The job name being monitored.
 * @param {number} timeoutMinutes - The timeout in minutes.
 * @param {string} [errorMsg] - Optional error message.
 * @param {{ login: string; url: string }} [approver] - Optional approver info.
 * @returns {Promise<void>}
 */
async function addSummary(
  status: "approved" | "timeout" | "error",
  jobName: string,
  timeoutMinutes: number,
  errorMsg?: string,
  approver: { login: string; url: string } = { login: "", url: "" }
): Promise<void> {
  let summary = "";
  if (status === "approved") {
    summary = `✅ Approval Watchdog Result\n\n- **Job:** \`${jobName}\`\n- **Status:** Approved\n\n🎉 The job was approved and started within the timeout.`;

    if (approver?.login.trim() !== "" && approver?.login.trim() !== "") {
      summary += `\n\n- **Approved By:** [${approver?.login}](${approver?.url})`;
    }
  } else if (status === "timeout") {
    summary = `⏰ Approval Watchdog Result\n\n- **Job:** \`${jobName}\`\n- **Status:** Timed Out\n- **Timeout:** ${timeoutMinutes} minutes\n\n🛑 The job was not approved in time. The workflow was cancelled.`;
  } else {
    summary = `❌ Approval Watchdog Result\n\n- **Job:** \`${jobName}\`\n- **Status:** Error\n\n**Error:**\n\`\`\`\n${errorMsg}\n\`\`\``;
  }

  await core.summary
    .addHeading("🐶 Watch Dog")
    .addRaw(summary, true)
    .addBreak()
    .write();
}

/**
 * Main function to run the watchdog logic.
 * Monitors the specified job for approval and cancels the workflow if not approved in time.
 * @returns {Promise<void>}
 */
export async function runWatchdog(): Promise<void> {
  try {
    const inputs = getInputs();
    const octokit = new Octokit({ auth: inputs.githubToken });

    const { owner, repo } = github.context.repo;
    const runId = github.context.runId;

    core.info(`🔍 Watchdog initialized for job: ${inputs.jobName}`);
    core.info(`⏳ Timeout = ${inputs.timeoutMinutes} minutes`);

    let approvalStartTime: number | null = null;

    while (true) {
      await new Promise((resolve) => setTimeout(resolve, 5000)); // poll every 5 seconds

      const jobsResponse = await octokit.rest.actions.listJobsForWorkflowRun({
        owner,
        repo,
        run_id: runId,
      });

      const job = jobsResponse.data.jobs.find((j) => j.name === inputs.jobName);

      if (!job) {
        throw new Error(
          `❌ Could not find job "${inputs.jobName}" in workflow run.`
        );
      }

      core.info(
        `📌 Job "${job.name}" status: ${job.status} | conclusion: ${job.conclusion}`
      );

      // 🎯 APPROVAL STATE → Waiting for approval
      if (job.status === "waiting") {
        if (approvalStartTime === null) {
          approvalStartTime = Date.now();
          core.info(
            `🛑 Job "${inputs.jobName}" is waiting for approval. Timer started.`
          );
        }

        // Check timeout
        const elapsedMs = Date.now() - approvalStartTime;
        const elapsedMinutes = elapsedMs / 1000 / 60;

        if (elapsedMinutes >= inputs.timeoutMinutes) {
          core.warning(
            `⏰ Timeout reached (${inputs.timeoutMinutes} min). Cancelling workflow run...`
          );

          await octokit.rest.actions.cancelWorkflowRun({
            owner,
            repo,
            run_id: runId,
          });

          await addSummary("timeout", inputs.jobName, inputs.timeoutMinutes);
          return;
        }

        continue; // keep polling
      }

      // 🎉 APPROVED
      if (job.status === "in_progress") {
        core.info(
          `✅ Job "${inputs.jobName}" has been approved! Attempting to fetch approver info...`
        );

        const approver = await findReviewer(octokit, repo, owner, runId);

        await addSummary(
          "approved",
          inputs.jobName,
          inputs.timeoutMinutes,
          "",
          approver
        );
        return;
      }

      // ❌ Job finished without approval
      if (job.conclusion === "failure" || job.conclusion === "cancelled") {
        await addSummary(
          "error",
          inputs.jobName,
          inputs.timeoutMinutes,
          `Job "${inputs.jobName}" did not reach approval state.`
        );
        core.setFailed(
          `❌ Job "${inputs.jobName}" did not reach approval state.`
        );
        return;
      }
    }
  } catch (err: any) {
    await addSummary(
      "error",
      core.getInput("job_name") || "unknown",
      parseInt(core.getInput("timeout_minutes") || "15", 10),
      err.message || err.toString()
    );
    core.setFailed(err.message || err.toString());
  }
}
