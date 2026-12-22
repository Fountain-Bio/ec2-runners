// Runs every 5 minutes. Terminates instances and MicroVMs that outlived the
// max lifetime or never picked up a job, removes stale runner registrations,
// deletes launch template versions that a stopped reconciler left behind, and
// keeps the MicroVM image current.

import { EC2Client } from "@aws-sdk/client-ec2";
import { LambdaMicrovmsClient } from "@aws-sdk/client-lambda-microvms";
import { S3Client } from "@aws-sdk/client-s3";
import { alert } from "./alerts.ts";
import { github } from "./app-secret.ts";
import { janitorConfig, type JanitorConfig } from "./config.ts";
import { deleteStaleLaunchTemplateVersions, listRunnerInstances, terminateInstances } from "./ec2.ts";
import { isGitHubError, type GitHubClient } from "./github.ts";
import { jobStore } from "./jobs.ts";
import { errorMessage, log } from "./log.ts";
import { describeMicrovmRunners, isMicrovmId, terminateMicrovms } from "./microvm.ts";
import { ensureMicrovmImage, type ImageStatus } from "./microvm-image.ts";
import { nodeDownload } from "./node-release.ts";
import { LAUNCH_GRACE_MS, classifyRunners, parseRunnerName } from "./pool.ts";

// The boot script powers an instance off at MaxMinutes. The janitor waits this
// much longer before terminating it, so the script's own shutdown runs first.
const LIFETIME_GRACE_MS = 5 * 60_000;
// A launch finishes within the reconciler's 5 minute timeout, so a per-launch
// launch template version this old is unused.
const STALE_VERSION_AGE_MS = 60 * 60_000;

const ec2 = new EC2Client({});
const microvms = new LambdaMicrovmsClient({});
const s3 = new S3Client({});

export async function janitor(): Promise<{
  terminated: string[];
  removedRunners: string[];
  deletedVersions: string[];
  microvmImage: ImageStatus | "error";
}> {
  const config = janitorConfig();
  const now = Date.now();
  const idleMs = config.IDLE_MINUTES * 60_000;
  const maxMs = config.MAX_MINUTES * 60_000 + LIFETIME_GRACE_MS;
  const gh = await github(config);

  const [ec2Instances, runners] = await Promise.all([listRunnerInstances(ec2, config.RUNNER_PREFIX), gh.listRunners(`${config.RUNNER_PREFIX}-`)]);
  // The MicroVMs of idle MicroVM runners, in the shape of instances, so the
  // idle and stale checks below cover both kinds of runner.
  const allInstances = [...ec2Instances, ...(await describeMicrovmRunners(microvms, runners))];
  const runnersByName = new Map(runners.map((r) => [r.name, r]));
  const instances = allInstances.filter((i) => i.state === "pending" || i.state === "running");

  const jobs = jobStore(config.JOBS_TABLE);
  const terminated: string[] = [];
  // Registrations deleted because their runner sat idle.
  const released: string[] = [];
  const failures: string[] = [];
  // Terminates one instance or MicroVM. A failure leaves the others' turn
  // unaffected and is thrown once the janitor has done the rest of its work.
  const terminate = async (id: string) => {
    try {
      if (isMicrovmId(id)) await terminateMicrovms(microvms, [id]);
      else await terminateInstances(ec2, [id]);
      terminated.push(id);
    } catch (err) {
      log("failed to terminate a runner", { id, error: errorMessage(err) });
      failures.push(`${id}: ${errorMessage(err)}`);
    }
  };
  // Each runner is finished before the next one starts. A MicroVM can only be
  // found through its registration, so a janitor that stopped after deleting
  // many registrations would leave their MicroVMs running until MaxMinutes.
  for (const inst of instances) {
    const age = now - inst.launchTime.getTime();
    const runner = inst.runnerName === undefined ? undefined : runnersByName.get(inst.runnerName);
    if (age > maxMs) {
      log("terminating instance past max lifetime", { ...inst, ageMinutes: Math.round(age / 60_000) });
      await terminate(inst.instanceId);
    } else if (age > idleMs && !runner?.busy) {
      if (inst.runnerName !== undefined && !(await releaseIdleRunner(gh, inst.runnerName))) continue;
      if (runner) released.push(runner.name);
      log("terminating idle instance", { ...inst, ageMinutes: Math.round(age / 60_000), runnerStatus: runner?.status ?? "missing" });
      await terminate(inst.instanceId);
      // Counts the runner against the job it was launched for. The reconciler
      // stops launching for a job whose runners keep going unused. A runner
      // that failed to terminate is not counted.
      const jobId = parseRunnerName(config.RUNNER_PREFIX, inst.runnerName ?? "")?.jobId;
      if (jobId === undefined || !terminated.includes(inst.instanceId)) continue;
      await jobs.recordIdleRunner(jobId).catch((e) => log("failed to record idle runner", { jobId, error: errorMessage(e) }));
    }
  }

  // Instances terminated above count as ended.
  const afterTermination = allInstances.map((i) => (terminated.includes(i.instanceId) ? { ...i, state: "shutting-down" } : i));
  const registrations = runners.filter((r) => !released.includes(r.name));
  const stale = classifyRunners({ prefix: config.RUNNER_PREFIX, registrations, instances: afterTermination, now, graceMs: LAUNCH_GRACE_MS })
    .filter(({ state }) => state === "stale")
    .map(({ registration }) => registration);
  for (const r of stale) {
    await gh.deleteRunner(r.id).catch((e) => log("failed to delete stale runner", { name: r.name, error: errorMessage(e) }));
  }

  const deletedVersions = await deleteStaleLaunchTemplateVersions(ec2, {
    launchTemplateId: config.LAUNCH_TEMPLATE_ID,
    runnerPrefix: config.RUNNER_PREFIX,
    maxAgeMs: STALE_VERSION_AGE_MS,
    now,
  }).catch((e) => {
    log("failed to delete stale launch template versions", { error: errorMessage(e) });
    return [];
  });

  const microvmImage = await keepMicrovmImageCurrent(config, gh);

  log("janitor done", {
    instances: instances.length,
    terminated: terminated.length,
    idleRunnersReleased: released.length,
    staleRunnersRemoved: stale.length,
    launchTemplateVersionsDeleted: deletedVersions.length,
    microvmImage,
  });
  if (failures.length > 0) throw new Error(`Failed to terminate ${failures.length} runners: ${failures.join("; ")}`);
  return { terminated, removedRunners: [...released, ...stale.map((r) => r.name)], deletedVersions, microvmImage };
}

// Deletes an idle runner's registration, so GitHub can no longer give the
// runner a job, and returns whether its instance or MicroVM is safe to
// terminate. The runner list the janitor read can be wrong about one runner: it
// is paginated, so a registration removed while the pages are read can push
// another one out of the result, and a runner can take a job after it was
// listed. This therefore looks the runner up by name first, and leaves the
// runner alone when it is busy, when GitHub refuses the deletion (as it does
// for a runner that is running a job), or when GitHub does not answer. The next
// janitor run judges that runner again.
async function releaseIdleRunner(gh: GitHubClient, name: string): Promise<boolean> {
  try {
    const runner = await gh.findRunner(name);
    if (runner?.busy) {
      log("kept a runner that took a job", { name });
      return false;
    }
    if (runner) {
      await gh.deleteRunner(runner.id).catch((err) => {
        // A 404 means the registration went away after the lookup, so no job
        // can reach the runner. A lookup that answers 404 is different: GitHub
        // also sends it when the app has lost access, so it keeps the runner.
        if (!isGitHubError(err, 404)) throw err;
      });
    }
    return true;
  } catch (err) {
    log("kept an idle runner whose registration was not deleted", { name, error: errorMessage(err) });
    return false;
  }
}

// Builds or refreshes the MicroVM image (microvm-image.ts) and alerts once
// when a build fails. A failure here is logged and leaves the rest of the
// janitor's work done: MicroVM jobs fall back to EC2 runners meanwhile.
async function keepMicrovmImageCurrent(config: JanitorConfig, gh: GitHubClient): Promise<ImageStatus | "error"> {
  try {
    const result = await ensureMicrovmImage(microvms, s3, {
      imageName: config.MICROVM_IMAGE_NAME,
      imageArn: config.MICROVM_IMAGE_ARN,
      region: config.AWS_REGION,
      memoryMiB: config.MICROVM_MEMORY_MIB,
      buildRoleArn: config.MICROVM_BUILD_ROLE_ARN,
      sourceBucket: config.MICROVM_SOURCE_BUCKET,
      releases: {
        runner: await gh.runnerDownload(config.RUNNER_VERSION, "arm64"),
        ghCli: await gh.ghCliDownload(),
        node: await nodeDownload(),
        bun: await gh.bunDownload(),
      },
      maxMinutes: config.MAX_MINUTES,
    });
    if (result.failure?.newlyFailed) {
      await alert(
        config.ALERT_TOPIC_ARN,
        "MicroVM image build failed",
        `Version ${result.failure.version} of MicroVM image ${config.MICROVM_IMAGE_NAME} failed to build: ${result.failure.reason}\n\n` +
          `Jobs labelled for MicroVMs run on EC2 runners until a build succeeds. The build log is in /aws/lambda-microvms/${config.MICROVM_IMAGE_NAME}. ` +
          `The janitor retries the build in 6 hours, or sooner when the runner, gh, Node.js, or Bun release or the image source changes.`,
      );
    }
    return result.status;
  } catch (err) {
    log("failed to keep the MicroVM image current", { error: errorMessage(err) });
    return "error";
  }
}
