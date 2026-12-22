import { beforeEach, expect, test, vi } from "vite-plus/test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { EC2Client } from "@aws-sdk/client-ec2";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { LambdaMicrovmsClient, ServiceQuotaExceededException } from "@aws-sdk/client-lambda-microvms";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SNSClient } from "@aws-sdk/client-sns";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { LambdaFunctionURLEvent } from "aws-lambda";
import { ReconcileLock } from "../src/lock.ts";
import { runnerName } from "../src/pool.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const WEBHOOK_SECRET = "hook-secret";
// What Secrets Manager holds. An undefined webhook secret makes the read fail.
let storedWebhookSecret: string | undefined = WEBHOOK_SECRET;
const RUNNER_SHA256 = "af4b794c1bc41d73d40535e3fe092a39f9679cd8d965954c2aca25a05ca41d32";
const PREFIX = "ec2-runners";

// src/index.ts reads its configuration at import time, so this runs before the import.
Object.assign(process.env, {
  AWS_REGION: "us-west-2",
  SECRET_ARN: "arn:secret",
  GITHUB_ORG: "example-org",
  TRIGGER_LABEL: "ec2",
  RUNNER_GROUP_ID: "1",
  RUNNER_PREFIX: PREFIX,
  RECONCILER_FUNCTION: "ec2-runners-reconciler",
  JOBS_TABLE: "ec2-runners-jobs",
  ALERT_TOPIC_ARN: "arn:topic",
  LAUNCH_TEMPLATE_ID: "lt-1",
  LAUNCH_TEMPLATE_VERSION: "1",
  SUBNET_IDS: "subnet-a,subnet-b,subnet-c",
  CACHE_BUCKET: "cache-bucket",
  IDLE_MINUTES: "20",
  MAX_MINUTES: "360",
  AMI_OWNER: "135269210855",
  AMI_NAME_PREFIX: "runs-on-v2.2-",
  RUNNER_VERSION: "latest",
  RECONCILE_RETRY_SECONDS: "0",
  GITHUB_SECOND_MS: "0",
  CPU_BASELINE_FAMILY: "m6i",
  BOOT_LOG_GROUP: "/ec2-runners/ec2-runners/boot",
  ALLOW_PUBLIC_REPOS: "false",
  MICROVM_LABEL: "microvm",
  MICROVM_IMAGE_ARN: "arn:aws:lambda:us-west-2:123456789012:microvm-image:ec2-runners-runner",
  MICROVM_EXECUTION_ROLE_ARN: "arn:aws:iam::123456789012:role/microvm-exec",
  MICROVM_FALLBACK_IMAGE: "ubuntu24-full-arm64",
  MICROVM_IMAGE_NAME: "ec2-runners-runner",
  MICROVM_MEMORY_MIB: "2048",
  MICROVM_BUILD_ROLE_ARN: "arn:aws:iam::123456789012:role/microvm-build",
  MICROVM_SOURCE_BUCKET: "microvm-source",
});

// Tests can move the clock forward but never back: the GitHub client's
// throttling schedules each request after the last one by Date.now, so moving
// the clock back would stall every later request.
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
const advanceClock = (ms: number) => (clockOffset += ms);

interface Call {
  name: string;
  // Each command's input has a different shape; the assertions know which one they read.
  input: any;
}
type Command = { constructor: { name: string }; input: any };

// ---- AWS stubs: every client shares its prototype's send() ----
let awsCalls: Call[] = [];
let ec2Handler: (name: string, input: any) => object = () => ({});
const record = (cmd: Command) => awsCalls.push({ name: cmd.constructor.name, input: cmd.input });
Object.assign(SecretsManagerClient.prototype, {
  send: async () => {
    if (storedWebhookSecret === undefined) throw new Error("Secrets Manager is unavailable");
    return { SecretString: JSON.stringify({ appId: "42", privateKey, webhookSecret: storedWebhookSecret }) };
  },
});
Object.assign(LambdaClient.prototype, {
  send: async (cmd: Command) => (record(cmd), { StatusCode: 202 }),
});
Object.assign(SNSClient.prototype, {
  send: async (cmd: Command) => (record(cmd), { MessageId: "m-1" }),
});
Object.assign(EC2Client.prototype, {
  send: async (cmd: Command) => (record(cmd), ec2Handler(cmd.constructor.name, cmd.input)),
});
// Lambda MicroVMs: RunMicrovm starts "microvm-1", and the image is current
// unless a test says otherwise. A handler that throws makes the call fail.
let microvmHandler: (name: string, input: any) => object = () => ({});
const microvmsWith =
  ({ microvms = {} as Record<string, { state: string; startedMinutesAgo: number }>, run = () => ({ microvmId: "microvm-1" }) as object } = {}) =>
  (name: string, input: any): object => {
    if (name === "RunMicrovmCommand") return run();
    if (name === "GetMicrovmCommand") {
      const vm = microvms[input.microvmIdentifier];
      if (!vm) throw new Error(`no MicroVM ${input.microvmIdentifier}`);
      return { microvmId: input.microvmIdentifier, state: vm.state, startedAt: new Date(Date.now() - vm.startedMinutesAgo * 60_000) };
    }
    if (name === "GetMicrovmImageCommand") return { imageArn: process.env.MICROVM_IMAGE_ARN, state: "UPDATED" };
    return {};
  };
Object.assign(LambdaMicrovmsClient.prototype, {
  send: async (cmd: Command) => (record(cmd), microvmHandler(cmd.constructor.name, cmd.input)),
});
Object.assign(S3Client.prototype, {
  send: async (cmd: Command) => (record(cmd), {}),
});

// ---- Jobs table stub: an in-memory table that understands the store's requests ----
let table = new Map<number, Record<string, any>>();
const conditionFailed = () => new ConditionalCheckFailedException({ message: "The conditional request failed", $metadata: {} });
Object.assign(DynamoDBDocumentClient.prototype, {
  send: async (cmd: Command) => {
    const { input } = cmd;
    switch (cmd.constructor.name) {
      case "PutCommand":
        if (table.has(input.Item.jobId)) throw conditionFailed();
        table.set(input.Item.jobId, { ...input.Item });
        return {};
      case "UpdateCommand": {
        const row = table.get(input.Key.jobId) ?? { jobId: input.Key.jobId };
        const values = input.ExpressionAttributeValues;
        if (input.UpdateExpression.startsWith("ADD launchFailures")) {
          row.launchFailures = (row.launchFailures ?? 0) + 1;
          table.set(row.jobId, row);
          return { Attributes: { launchFailures: row.launchFailures } };
        }
        if (input.UpdateExpression.startsWith("ADD idleRunners")) {
          if (!table.has(row.jobId)) throw conditionFailed();
          row.idleRunners = (row.idleRunners ?? 0) + 1;
          return {};
        }
        if (input.ConditionExpression && row.status !== values[":queued"]) throw conditionFailed();
        row.status = values[":done"] ?? values[":failed"];
        if (values[":error"]) row.error = values[":error"];
        table.set(row.jobId, row);
        return {};
      }
      case "ScanCommand":
        return { Items: [...table.values()].filter((r) => r.status === "queued") };
      default:
        throw new Error(`unexpected ${cmd.constructor.name}`);
    }
  },
});

// ---- GitHub stub: Octokit sends every request through globalThis.fetch ----
// The janitor's Node.js release lookup also fetches, from nodejs.org, and its
// routes sit beside GitHub's (keyed by path). A string body is sent as is.
type Route = { status?: number; body?: unknown; headers?: Record<string, string> };
let ghCalls: { key: string; search: string; body: any }[] = [];
// A list of routes answers with each in turn, then keeps answering with the last.
let ghRoutes: Record<string, Route | Route[]> = {};
// Runners registered through generate-jitconfig and not yet deleted. The
// runner list reports them, as GitHub does, so a later reconcile pass sees the
// runners an earlier pass registered.
type Registered = { id: number; name: string; busy: boolean; status: string; labels: { name: string }[] };
let registered: Registered[] = [];
// Runners that GitHub knows but the paginated runner list leaves out.
let unlisted: Registered[] = [];
Object.assign(globalThis, {
  fetch: async (url: string, init: RequestInit = {}) => {
    const { pathname, search } = new URL(url);
    const key = `${init.method ?? "GET"} ${pathname}`;
    // Octokit sends JSON request bodies as strings.
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    ghCalls.push({ key, search, body });
    const listed = ghRoutes[key];
    const route = Array.isArray(listed) ? (listed.length > 1 ? listed.shift() : listed[0]) : listed;
    const status = route?.status ?? 200;
    let responseBody = route?.body as any;
    if (key === "POST /orgs/example-org/actions/runners/generate-jitconfig" && status === 201) {
      registered.push({
        id: responseBody.runner.id,
        name: body.name,
        busy: false,
        status: "offline",
        labels: body.labels.map((name: string) => ({ name })),
      });
    }
    const labelled = /^POST \/orgs\/example-org\/actions\/runners\/(\d+)\/labels$/.exec(key);
    if (labelled && status === 200) {
      for (const r of registered) if (r.id === Number(labelled[1])) r.labels.push(...body.labels.map((name: string) => ({ name })));
    }
    const deleted = /^DELETE \/orgs\/example-org\/actions\/runners\/(\d+)$/.exec(key);
    if (deleted && status === 204) registered = registered.filter((r) => r.id !== Number(deleted[1]));
    if (key === "GET /orgs/example-org/actions/runners" && responseBody?.runners) {
      const name = new URLSearchParams(search).get("name");
      const runners = [...responseBody.runners, ...registered];
      // A lookup by name also finds a runner the paginated list missed.
      responseBody = { ...responseBody, runners: name === null ? runners : [...runners, ...unlisted].filter((r) => r.name === name) };
    }
    // GitHub's created filter compares the run's original creation time, for a re-run too.
    const createdSince = new URLSearchParams(search).get("created")?.replace(">=", "");
    if (createdSince && responseBody?.workflow_runs) {
      responseBody = {
        ...responseBody,
        workflow_runs: responseBody.workflow_runs.filter((r: { created_at: string }) => r.created_at >= createdSince),
      };
    }
    const res = route
      ? new Response(status === 204 ? null : typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody), {
          status,
          headers: { "content-type": "application/json", ...route.headers },
        })
      : new Response(JSON.stringify({ message: `no route for ${key}` }), { status: 500, headers: { "content-type": "application/json" } });
    // A real fetch response carries its URL, which Octokit's paginator reads.
    return Object.defineProperty(res, "url", { value: url });
  },
});

const baseRoutes = (): Record<string, Route> => ({
  "GET /orgs/example-org/installation": { body: { id: 99 } },
  "POST /app/installations/99/access_tokens": {
    status: 201,
    body: { token: "ghs_test", expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: {}, repository_selection: "all" },
  },
  "GET /repos/actions/runner/releases/latest": {
    body: {
      tag_name: "v2.338.0",
      assets: ["x64", "arm64"].map((arch) => ({
        name: `actions-runner-linux-${arch}-2.338.0.tar.gz`,
        browser_download_url: `https://github.com/actions/runner/releases/download/v2.338.0/actions-runner-linux-${arch}-2.338.0.tar.gz`,
        digest: `sha256:${RUNNER_SHA256}`,
      })),
    },
  },
  "GET /repos/cli/cli/releases/latest": {
    body: {
      tag_name: "v2.103.3",
      assets: [
        {
          name: "gh_2.103.3_linux_arm64.tar.gz",
          browser_download_url: "https://github.com/cli/cli/releases/download/v2.103.3/gh_2.103.3_linux_arm64.tar.gz",
          digest: `sha256:${RUNNER_SHA256}`,
        },
      ],
    },
  },
  "GET /repos/oven-sh/bun/releases/latest": {
    body: {
      tag_name: "bun-v1.4.4",
      assets: [
        {
          name: "bun-linux-aarch64.zip",
          browser_download_url: "https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-aarch64.zip",
          digest: `sha256:${RUNNER_SHA256}`,
        },
      ],
    },
  },
  "GET /dist/index.json": { body: [{ version: "v26.13.1", lts: "Lithium" }] },
  "GET /dist/v26.13.1/SHASUMS256.txt": { body: `${RUNNER_SHA256}  node-v26.13.1-linux-arm64.tar.gz\n` },
  "GET /orgs/example-org/actions/runners": { body: { total_count: 0, runners: [] } },
  "GET /orgs/example-org/actions/runner-groups/1": { body: { id: 1, name: "Default", allows_public_repositories: false } },
  "POST /orgs/example-org/actions/runners/generate-jitconfig": {
    status: 201,
    body: { runner: { id: 1001, name: "registered" }, encoded_jit_config: "JITCFG" },
  },
  "POST /orgs/example-org/actions/runners/1001/labels": { body: { total_count: 1, labels: [] } },
});

// GitHub's view of a job, for GET /repos/{repo}/actions/jobs/{id}.
function githubJob(repo: string, id: number, status = "queued") {
  ghRoutes[`GET /repos/${repo}/actions/jobs/${id}`] = {
    body: { id, run_id: 777, status, labels: [], runner_name: null, html_url: `https://github.com/${repo}/actions/runs/777/job/${id}` },
  };
}

// A runner registration as GitHub lists it.
const registration = (id: number, name: string, labels: string[], busy = false) => ({
  id,
  name,
  busy,
  status: busy ? "online" : "offline",
  labels: labels.map((l) => ({ name: l })),
});

const instance = (id: string, state: string, launchedMinutesAgo: number, runner: string) => ({
  InstanceId: id,
  State: { Name: state },
  LaunchTime: new Date(Date.now() - launchedMinutesAgo * 60_000).toISOString(),
  Tags: [{ Key: "ec2-runners:runner-name", Value: runner }],
});

// EC2 answers for launches that succeed on the first fleet call. `instances`
// is what DescribeInstances reports.
function ec2With({ instances = [] as object[], instanceTypes = ["c7a.xlarge"], fleet = "ok" as "ok" | "no-capacity" } = {}) {
  return (name: string, input?: any): object => {
    if (name === "DescribeInstancesCommand") return { Reservations: [{ Instances: instances }] };
    if (name === "DescribeImagesCommand") {
      const arm64 = input?.Filters?.[0].Values[0].endsWith("-arm64-*");
      return {
        Images: [
          {
            ImageId: arm64 ? "ami-arm64" : "ami-new",
            Architecture: arm64 ? "arm64" : "x86_64",
            CreationDate: "2026-10-01T00:00:00Z",
            RootDeviceName: "/dev/sda1",
            BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeSize: 75 } }],
          },
        ],
      };
    }
    if (name === "GetInstanceTypesFromInstanceRequirementsCommand") return { InstanceTypes: instanceTypes.map((t) => ({ InstanceType: t })) };
    if (name === "CreateLaunchTemplateVersionCommand") return { LaunchTemplateVersion: { VersionNumber: 3 } };
    if (name === "CreateFleetCommand")
      return fleet === "ok"
        ? { Instances: [{ InstanceIds: ["i-9"], InstanceType: "c7a.xlarge", Lifecycle: "spot" }] }
        : { Instances: [], Errors: [{ ErrorCode: "InsufficientInstanceCapacity", ErrorMessage: "none" }] };
    return {};
  };
}

const queuedRow = (jobId: number, labels: string[], { repo = "example-org/app", idleRunners = 0, queuedAt = undefined as number | undefined } = {}) =>
  table.set(jobId, {
    jobId,
    repo,
    runId: 777,
    labels,
    status: "queued",
    launchFailures: 0,
    idleRunners,
    ...(queuedAt === undefined ? {} : { queuedAt }),
  });

// The lock's DynamoDB behavior is covered by test/integration. Here every
// reconcile takes the lock and runs one pass.
Object.assign(ReconcileLock.prototype, {
  runExclusive: async ({ pass }: { pass: (takeRequest: () => Promise<boolean>) => Promise<unknown> }) => pass(async () => false),
});

const { webhook, reconciler: reconcilerHandler, janitor } = await import("../src/index.ts");
// The stubbed lock always runs the pass, so the handler always returns its result.
const reconciler = async (...args: Parameters<typeof reconcilerHandler>) => (await reconcilerHandler(...args))!;

beforeEach(() => {
  awsCalls = [];
  ghCalls = [];
  ghRoutes = baseRoutes();
  storedWebhookSecret = WEBHOOK_SECRET;
  registered = [];
  unlisted = [];
  ec2Handler = ec2With();
  microvmHandler = microvmsWith();
  table = new Map();
});

// Builds a function URL event the way Lambda delivers a signed GitHub webhook.
function delivery(eventName: string, payload: object, { secret = WEBHOOK_SECRET, base64 = false } = {}): LambdaFunctionURLEvent {
  const body = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  return {
    headers: { "X-GitHub-Event": eventName, "X-Hub-Signature-256": sig, "X-GitHub-Delivery": "d-1" },
    body: base64 ? Buffer.from(body).toString("base64") : body,
    isBase64Encoded: base64,
  } as Partial<LambdaFunctionURLEvent> as LambdaFunctionURLEvent;
}

const jobEvent = (
  action: string,
  labels: string[],
  { org = "example-org", isPrivate = true, id = 555, runnerName = null as string | null } = {},
) => ({
  action,
  organization: { login: org },
  repository: { full_name: `${org}/app`, private: isPrivate },
  workflow_job: { id, run_id: 777, labels, runner_name: runnerName, html_url: `https://github.com/${org}/app/actions/runs/777/job/${id}` },
});

const reconcilerInvokes = () => awsCalls.filter((c) => c.name === "InvokeCommand");
const alerts = () => awsCalls.filter((c) => c.name === "PublishCommand").map((c) => c.input);
const fleetCalls = () => awsCalls.filter((c) => c.name === "CreateFleetCommand");

test("webhook rejects a bad signature", async () => {
  const res = await webhook(delivery("workflow_job", jobEvent("queued", ["ec2"]), { secret: "nope" }));
  expect(res.statusCode).toBe(401);
  expect(awsCalls).toHaveLength(0);
});

test("webhook accepts a rotated secret within minutes, and keeps the last good one while Secrets Manager fails", async () => {
  const signedWith = async (secret: string) => (await webhook(delivery("ping", {}, { secret }))).statusCode;
  expect(await signedWith(WEBHOOK_SECRET)).toBe(200);

  storedWebhookSecret = "rotated";
  advanceClock(6 * 60_000);
  expect(await signedWith("rotated")).toBe(200);
  expect(await signedWith(WEBHOOK_SECRET)).toBe(401);

  storedWebhookSecret = undefined;
  advanceClock(6 * 60_000);
  expect(await signedWith("rotated")).toBe(200);

  // Later tests sign with the original secret, which the handlers read once the cache lapses.
  storedWebhookSecret = WEBHOOK_SECRET;
  advanceClock(6 * 60_000);
  expect(await signedWith(WEBHOOK_SECRET)).toBe(200);
});

test("webhook records a queued ec2 job and invokes the reconciler", async () => {
  const res = await webhook(delivery("workflow_job", jobEvent("queued", ["ec2", "cpu=4"]), { base64: true }));
  expect(res.statusCode).toBe(202);
  expect(table.get(555)).toMatchObject({ repo: "example-org/app", runId: 777, labels: ["ec2", "cpu=4"], status: "queued" });
  expect(reconcilerInvokes()).toHaveLength(1);
  expect(reconcilerInvokes()[0]!.input).toMatchObject({ FunctionName: "ec2-runners-reconciler", InvocationType: "Event" });
});

test("webhook ignores other events, actions, orgs, labels, and public repositories", async () => {
  const cases = [
    delivery("ping", { zen: "hi" }),
    delivery("workflow_job", jobEvent("waiting", ["ec2"])),
    delivery("workflow_job", jobEvent("queued", ["ec2"], { org: "someone-else" })),
    delivery("workflow_job", jobEvent("queued", ["ubuntu-latest"])),
    delivery("workflow_job", jobEvent("queued", ["ec2"], { isPrivate: false })),
  ];
  for (const event of cases) {
    const res = await webhook(event);
    expect(res.statusCode, res.body).toBe(200);
  }
  expect(awsCalls).toHaveLength(0);
  expect(table.size).toBe(0);
});

test("webhook alerts on labels that can never launch", async () => {
  const res = await webhook(delivery("workflow_job", jobEvent("queued", ["ec2", "cpu=lots"])));
  expect(res.statusCode).toBe(200);
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]!.Message).toContain("cpu=lots");
  expect(table.size).toBe(0);
  expect(reconcilerInvokes()).toHaveLength(0);
});

test("webhook marks started and completed jobs done", async () => {
  queuedRow(555, ["ec2"]);
  const ownRunner = runnerName(PREFIX, 555);
  await webhook(delivery("workflow_job", jobEvent("in_progress", ["ec2"], { runnerName: ownRunner })));
  expect(table.get(555)?.status).toBe("done");
  // A job on the runner launched for it changes nothing for other jobs.
  expect(reconcilerInvokes()).toHaveLength(0);

  await webhook(delivery("workflow_job", jobEvent("completed", ["ec2"], { id: 556 })));
  expect(table.get(556)?.status).toBe("done");
});

test("webhook reconciles when a job is cancelled in the queue, which GitHub reports with an empty runner name", async () => {
  await webhook(delivery("workflow_job", jobEvent("completed", ["ec2"], { runnerName: "" })));
  expect(reconcilerInvokes()).toHaveLength(1);
});

test("webhook reconciles when a job ends before it started", async () => {
  const cancelled = { ...jobEvent("completed", ["ec2"], { id: 600 }), conclusion: "cancelled" };
  expect((await webhook(delivery("workflow_job", cancelled))).statusCode).toBe(202);
  expect(reconcilerInvokes()).toHaveLength(1);

  // A job that ran on a runner leaves nothing to clean up.
  await webhook(delivery("workflow_job", jobEvent("completed", ["ec2"], { id: 601, runnerName: runnerName(PREFIX, 601) })));
  expect(reconcilerInvokes()).toHaveLength(1);
});

test("webhook reconciles when a job starts on a runner launched for another job", async () => {
  const res = await webhook(delivery("workflow_job", jobEvent("in_progress", ["ec2"], { id: 600, runnerName: runnerName(PREFIX, 555) })));
  expect(res.statusCode).toBe(202);
  expect(reconcilerInvokes()).toHaveLength(1);
});

test("a queued event that arrives after the start event leaves the job done", async () => {
  await webhook(delivery("workflow_job", jobEvent("in_progress", ["ec2"], { runnerName: runnerName(PREFIX, 555) })));
  await webhook(delivery("workflow_job", jobEvent("queued", ["ec2"])));
  expect(table.get(555)?.status).toBe("done");
});

test("reconciler launches a runner for a queued job with none available", async () => {
  queuedRow(555, ["ec2", "cpu=4"]);
  githubJob("example-org/app", 555);

  const result = await reconciler();
  expect(result.outcomes).toEqual({ 555: "launched" });

  const jit = ghCalls.find((c) => c.key.endsWith("generate-jitconfig"))!;
  expect(jit.body.name).toMatch(/^ec2-runners-555-[0-9a-z]+$/);
  expect(jit.body).toMatchObject({ runner_group_id: 1, labels: ["ec2", "cpu=4"], work_folder: "/home/runner/work" });

  const version = awsCalls.find((c) => c.name === "CreateLaunchTemplateVersionCommand")!.input;
  expect(version.LaunchTemplateData.ImageId).toBe("ami-new");
  // The default 40 GiB disk is raised to the 75 GiB snapshot size.
  expect(version.LaunchTemplateData.BlockDeviceMappings[0].Ebs.VolumeSize).toBe(75);
  const script = Buffer.from(version.LaunchTemplateData.UserData, "base64").toString();
  expect(script).toMatch(/JIT_CONFIG='JITCFG'/);
  expect(script).toContain(`RUNNER_SHA256='${RUNNER_SHA256}'`);
  expect(script).toContain("actions-runner-linux-x64-2.338.0.tar.gz");
  const tags = Object.fromEntries(version.LaunchTemplateData.TagSpecifications[0].Tags.map((t: { Key: string; Value: string }) => [t.Key, t.Value]));
  expect(tags).toMatchObject({
    "ec2-runners:stack": PREFIX,
    "ec2-runners:runner-name": jit.body.name,
    "ec2-runners:repo": "example-org/app",
    "ec2-runners:run-id": "777",
  });
  expect(fleetCalls()).toHaveLength(1);
  // The stack's CPU floor reaches both the instance type check and the fleet.
  const floor = { Cpu: { References: [{ InstanceFamily: "m6i" }] } };
  expect(
    awsCalls.find((c) => c.name === "GetInstanceTypesFromInstanceRequirementsCommand")!.input.InstanceRequirements.BaselinePerformanceFactors,
  ).toEqual(floor);
  expect(fleetCalls()[0]!.input.LaunchTemplateConfigs[0].Overrides[0].InstanceRequirements.BaselinePerformanceFactors).toEqual(floor);
});

test("reconciler launches nothing when two jobs swap runners", async () => {
  // Job 600 started on the runner launched for job 555. Job 600's own runner
  // is idle and has the labels job 555 needs.
  queuedRow(555, ["ec2"]);
  const runner600 = runnerName(PREFIX, 600);
  ghRoutes["GET /orgs/example-org/actions/runners"] = {
    body: {
      total_count: 2,
      runners: [registration(1, runnerName(PREFIX, 555), ["ec2"], true), registration(2, runner600, ["ec2"])],
    },
  };
  ec2Handler = ec2With({ instances: [instance("i-600", "pending", 1, runner600)] });

  const result = await reconciler();
  expect(result).toMatchObject({ queued: 1, available: 1, outcomes: {} });
  expect(fleetCalls()).toHaveLength(0);
});

test("reconciler launches for a job whose only fitting runner was taken", async () => {
  // Job 600 ([ec2]) took the cpu=8 runner launched for job 555. Job 600's own
  // runner is idle but lacks cpu=8.
  queuedRow(555, ["ec2", "cpu=8"]);
  githubJob("example-org/app", 555);
  const runner600 = runnerName(PREFIX, 600);
  ghRoutes["GET /orgs/example-org/actions/runners"] = {
    body: {
      total_count: 2,
      runners: [registration(1, runnerName(PREFIX, 555), ["ec2", "cpu=8"], true), registration(2, runner600, ["ec2"])],
    },
  };
  ec2Handler = ec2With({ instances: [instance("i-600", "running", 1, runner600)] });

  expect((await reconciler()).outcomes).toEqual({ 555: "launched" });
});

test("reconciler launches nothing while the runner group allows public repositories", async () => {
  queuedRow(559, ["ec2"]);
  githubJob("example-org/app", 559);
  ghRoutes["GET /orgs/example-org/actions/runner-groups/1"] = { body: { id: 1, name: "Default", allows_public_repositories: true } };
  // A private result is cached for an hour, so this test moves the clock past
  // the result cached by earlier tests.
  advanceClock(2 * 3600_000);
  expect(await reconciler()).toEqual({ queued: 0, available: 0, outcomes: {}, retired: [] });
  expect(await reconciler()).toEqual({ queued: 0, available: 0, outcomes: {}, retired: [] });
  // One alert for the two reconciles.
  expect(alerts()).toHaveLength(1);
  expect(fleetCalls()).toHaveLength(0);

  // Launches resume once the group is private again.
  ghRoutes["GET /orgs/example-org/actions/runner-groups/1"] = { body: { id: 1, name: "Default", allows_public_repositories: false } };
  expect((await reconciler()).outcomes).toEqual({ 559: "launched" });
});

test("reconciler starts no launch without time to finish it", async () => {
  queuedRow(560, ["ec2"]);
  githubJob("example-org/app", 560);
  const result = await reconciler(undefined, { getRemainingTimeInMillis: () => 60_000 });
  expect(result.outcomes).toEqual({ 560: "deferred" });
  expect(table.get(560)?.status).toBe("queued");
  expect(fleetCalls()).toHaveLength(0);
});

test("reconciler retires an idle runner whose job ended before it started", async () => {
  // Job 600 was cancelled while queued. Its runner is up and idle, and no job waits.
  const runner600 = runnerName(PREFIX, 600);
  ghRoutes["GET /orgs/example-org/actions/runners"] = { body: { total_count: 1, runners: [registration(5, runner600, ["ec2"])] } };
  ghRoutes["DELETE /orgs/example-org/actions/runners/5"] = { status: 204 };
  ec2Handler = ec2With({ instances: [instance("i-600", "running", 1, runner600)] });

  const result = await reconciler();
  expect(result.retired).toEqual([runner600]);
  expect(ghCalls.map((c) => c.key)).toContain("DELETE /orgs/example-org/actions/runners/5");
  expect(awsCalls.find((c) => c.name === "TerminateInstancesCommand")?.input).toEqual({ InstanceIds: ["i-600"] });
});

test("reconciler keeps an idle runner that a queued job can use", async () => {
  // Job 600's runner is spare for job 600, which was cancelled, but job 601 fits it.
  queuedRow(601, ["ec2"]);
  const runner600 = runnerName(PREFIX, 600);
  ghRoutes["GET /orgs/example-org/actions/runners"] = { body: { total_count: 1, runners: [registration(5, runner600, ["ec2"])] } };
  ec2Handler = ec2With({ instances: [instance("i-600", "running", 1, runner600)] });

  const result = await reconciler();
  expect(result).toMatchObject({ outcomes: {}, retired: [] });
  expect(awsCalls.some((c) => c.name === "TerminateInstancesCommand")).toBe(false);
});

// Job 555's runner, launched some minutes ago, with its instance running.
function runnerOf555(minutesAgo: number, status: "online" | "offline") {
  const name = runnerName(PREFIX, 555, Date.now() - minutesAgo * 60_000);
  ghRoutes["GET /orgs/example-org/actions/runners"] = { body: { total_count: 1, runners: [{ ...registration(5, name, ["ec2"]), status }] } };
  ec2Handler = ec2With({ instances: [instance("i-555", "running", minutesAgo, name)] });
  githubJob("example-org/app", 555);
  return name;
}

test("reconciler launches again for a job whose runner never connected to GitHub", async () => {
  queuedRow(555, ["ec2"]);
  // A minute after the launch the runner may still be booting.
  runnerOf555(1, "offline");
  expect((await reconciler()).outcomes).toEqual({});
  runnerOf555(6, "online");
  expect((await reconciler()).outcomes).toEqual({});
  runnerOf555(6, "offline");
  expect((await reconciler()).outcomes).toEqual({ 555: "launched" });
});

test("reconciler stops at two runners for a job while neither connects", async () => {
  queuedRow(555, ["ec2"]);
  const names = [12, 6].map((minutesAgo) => runnerName(PREFIX, 555, Date.now() - minutesAgo * 60_000));
  const runners = names.map((name, i) => ({ ...registration(i + 1, name, ["ec2"]), status: "offline" }));
  ghRoutes["GET /orgs/example-org/actions/runners"] = { body: { total_count: 2, runners } };
  ec2Handler = ec2With({ instances: names.map((name, i) => instance(`i-${i}`, "running", 12, name)) });
  githubJob("example-org/app", 555);
  await reconciler();
  expect(awsCalls.some((c) => c.name === "CreateFleetCommand")).toBe(false);
  expect(table.get(555)?.status).toBe("queued");

  // The janitor terminated the older one and counted it, which leaves the job's total at two.
  table.get(555)!.idleRunners = 1;
  ghRoutes["GET /orgs/example-org/actions/runners"] = { body: { total_count: 1, runners: [runners[1]] } };
  await reconciler();
  expect(awsCalls.some((c) => c.name === "CreateFleetCommand")).toBe(false);
});

test("a job at its runner limit leaves a newer job's booting runner to that job", async () => {
  const runners = [
    { jobId: 555, minutesAgo: 12 },
    { jobId: 555, minutesAgo: 6 },
    { jobId: 556, minutesAgo: 1 },
  ].map(({ jobId, minutesAgo }, i) => ({
    ...registration(i + 1, runnerName(PREFIX, jobId, Date.now() - minutesAgo * 60_000), ["ec2"]),
    status: "offline",
  }));
  ghRoutes["GET /orgs/example-org/actions/runners"] = { body: { total_count: 3, runners } };
  ec2Handler = ec2With({ instances: runners.map((r) => instance(`i-${r.id}`, "running", 12, r.name)) });
  for (const jobId of [555, 556]) {
    queuedRow(jobId, ["ec2"]);
    githubJob("example-org/app", jobId);
  }
  expect((await reconciler()).outcomes).toEqual({ 555: "waiting for runners" });

  // The janitor has terminated and counted both of job 555's runners.
  ghRoutes["GET /orgs/example-org/actions/runners"] = { body: { total_count: 1, runners: runners.slice(2) } };
  table.get(555)!.idleRunners = 2;
  expect((await reconciler()).outcomes).toEqual({ 555: "failed" });
});

test("reconciler retires a runner that never connected once its job is gone", async () => {
  const name = runnerOf555(6, "offline");
  ghRoutes["DELETE /orgs/example-org/actions/runners/5"] = { status: 204 };
  expect((await reconciler()).retired).toEqual([name]);
});

test("reconciler marks done a job GitHub already started", async () => {
  queuedRow(555, ["ec2"]);
  githubJob("example-org/app", 555, "in_progress");
  expect((await reconciler()).outcomes).toEqual({ 555: "already started" });
  expect(table.get(555)?.status).toBe("done");
  expect(fleetCalls()).toHaveLength(0);
});

test("reconciler keeps launching other jobs when one job's GitHub lookup fails", async () => {
  // Job 555 asks for more than job 556's runner offers, so that runner never covers it.
  queuedRow(555, ["ec2", "cpu=4"]);
  queuedRow(556, ["ec2"]);
  queuedRow(557, ["ec2"]);
  githubJob("example-org/app", 556);
  // Job 555 has no route, so GitHub answers 500. Job 557's repository is gone.
  ghRoutes["GET /repos/example-org/app/actions/jobs/557"] = { status: 404, body: { message: "Not Found" } };

  const result = await reconciler();
  // Job 556 launched in the first pass; later passes retried only job 555.
  expect(result.outcomes).toEqual({ 555: "error" });
  expect(ghCalls.filter((c) => c.key.endsWith("generate-jitconfig")).map((c) => c.body.name)).toEqual([expect.stringMatching(/^ec2-runners-556-/)]);
  expect(table.get(555)?.status).toBe("queued");
  expect(table.get(557)?.status).toBe("done");
});

test("reconciler keeps a just-queued job that GitHub answers 404 for, and drops it after 2 minutes", async () => {
  // GitHub's job API can lag the queued webhook by a few seconds.
  queuedRow(559, ["ec2"], { queuedAt: Date.now() });
  ghRoutes["GET /repos/example-org/app/actions/jobs/559"] = { status: 404, body: { message: "Not Found" } };

  expect((await reconciler()).outcomes).toEqual({ 559: "not visible yet" });
  expect(table.get(559)?.status).toBe("queued");
  // The invocation asked again on each of its passes, more passes than a failed launch gets.
  expect(callsTo("GET /repos/example-org/app/actions/jobs/559")).toBe(24);
  expect(fleetCalls()).toHaveLength(0);

  advanceClock(2 * 60_000);
  expect((await reconciler()).outcomes).toEqual({ 559: "gone" });
  expect(table.get(559)?.status).toBe("done");
});

test("reconciler launches for a just-queued job once GitHub shows it", async () => {
  queuedRow(560, ["ec2"], { queuedAt: Date.now() });
  ghRoutes["GET /repos/example-org/app/actions/jobs/560"] = { status: 404, body: { message: "Not Found" } };
  expect((await reconciler()).outcomes).toEqual({ 560: "not visible yet" });

  githubJob("example-org/app", 560);
  expect((await reconciler()).outcomes).toEqual({ 560: "launched" });
});

test("reconciler fails a job whose labels no instance type matches, and alerts once", async () => {
  queuedRow(556, ["ec2", "cpu=3"]);
  githubJob("example-org/app", 556);
  ec2Handler = ec2With({ instanceTypes: [] });

  expect((await reconciler()).outcomes).toEqual({ 556: "failed" });
  expect(table.get(556)).toMatchObject({ status: "failed", error: expect.stringContaining("cpu=3") });
  expect(alerts()).toHaveLength(1);
  // Nothing was registered for the job.
  expect(ghCalls.some((c) => c.key.endsWith("generate-jitconfig"))).toBe(false);

  // A failed job is no longer queued, so later reconciles leave it alone.
  expect((await reconciler()).outcomes).toEqual({});
  expect(alerts()).toHaveLength(1);
});

test("reconciler fails a job after two of its runners went unused, and alerts once", async () => {
  queuedRow(558, ["ec2"], { idleRunners: 2 });
  githubJob("example-org/app", 558);
  expect((await reconciler()).outcomes).toEqual({ 558: "failed" });
  expect(table.get(558)).toMatchObject({ status: "failed", error: expect.stringContaining("runner group 1") });
  expect(alerts()).toHaveLength(1);
  expect(fleetCalls()).toHaveLength(0);
});

test("reconciler retries a launch that lacks capacity within the invocation", async () => {
  queuedRow(557, ["ec2"]);
  githubJob("example-org/app", 557);
  ghRoutes["DELETE /orgs/example-org/actions/runners/1001"] = { status: 204 };
  let fleetCalls = 0;
  const launching = ec2With();
  const short = ec2With({ fleet: "no-capacity" });
  // Every subnet lacks capacity on the first pass; the second pass gets an instance.
  ec2Handler = (name) => {
    if (name === "CreateFleetCommand") fleetCalls++;
    return (fleetCalls <= 6 ? short : launching)(name);
  };

  expect((await reconciler()).outcomes).toEqual({ 557: "launched" });
  expect(table.get(557)).toMatchObject({ status: "queued", launchFailures: 1 });
  expect(alerts()).toHaveLength(0);
});

type Pass = (takeRequest: () => Promise<boolean>) => Promise<unknown>;

// Runs the reconciler with a real retry delay, from a second copy of the
// handlers; the other tests retry at once. runExclusive stands in for the lock.
async function reconcilerWithRetryDelay(runExclusive: (pass: Pass) => Promise<unknown>, context?: { getRemainingTimeInMillis: () => number }) {
  vi.resetModules();
  vi.stubEnv("RECONCILE_RETRY_SECONDS", "30");
  const lock = await import("../src/lock.ts");
  Object.assign(lock.ReconcileLock.prototype, { runExclusive: ({ pass }: { pass: Pass }) => runExclusive(pass) });
  const handlers = await import("../src/index.ts");
  const result = await handlers.reconciler(undefined, context);
  vi.unstubAllEnvs();
  return result;
}

test("launch failures and GitHub errors count toward one limit of attempts", async () => {
  queuedRow(557, ["ec2"]);
  const found = { body: { id: 557, status: "queued", labels: ["ec2"], html_url: "https://github.com/example-org/app/runs/557" } };
  const forbidden = { status: 403, body: { message: "Resource not accessible by integration" } };
  ghRoutes["GET /repos/example-org/app/actions/jobs/557"] = Array.from({ length: 10 }, () => [found, forbidden]).flat();
  ghRoutes["DELETE /orgs/example-org/actions/runners/1001"] = { status: 204 };
  ec2Handler = ec2With({ fleet: "no-capacity" });
  await reconciler();
  expect(ghCalls.filter((c) => c.key === "GET /repos/example-org/app/actions/jobs/557")).toHaveLength(6);
});

test("a request near the end of an invocation does not retry a failed launch early", async () => {
  queuedRow(557, ["ec2"]);
  githubJob("example-org/app", 557);
  ghRoutes["DELETE /orgs/example-org/actions/runners/1001"] = { status: 204 };
  ec2Handler = ec2With({ fleet: "no-capacity" });
  // Too little time is left to wait for the retry, so each pass returns, and a request starts another.
  await reconcilerWithRetryDelay(
    async (pass) => {
      await pass(async () => false);
      return pass(async () => false);
    },
    { getRemainingTimeInMillis: () => 140_000 },
  );
  expect(table.get(557)?.launchFailures).toBe(1);
});

test("a job queued while the reconciler waits to retry another launch gets its runner before that retry", async () => {
  queuedRow(557, ["ec2", "cpu=8"]);
  githubJob("example-org/app", 557);
  githubJob("example-org/app", 558);
  ghRoutes["DELETE /orgs/example-org/actions/runners/1001"] = { status: 204 };
  let capacityFor8 = false;
  const [launching, short] = [ec2With(), ec2With({ fleet: "no-capacity" })];
  ec2Handler = (name, input) => {
    if (name !== "CreateFleetCommand") return launching(name, input);
    const cpu = input.LaunchTemplateConfigs[0].Overrides[0].InstanceRequirements.VCpuCount.Min;
    return (cpu === 8 && !capacityFor8 ? short : launching)(name);
  };
  const launchedFor = () => registered.map((r) => r.labels.map((l) => l.name));

  let polls = 0;
  const takeRequest = async () => {
    if (++polls === 1) {
      // The webhook's invocation for job 558 finds the lock held and leaves a request.
      queuedRow(558, ["ec2"]);
      return true;
    }
    // Job 558 has its runner, and job 557 was not tried again early.
    expect(launchedFor()).toEqual([["ec2"]]);
    expect(table.get(557)?.launchFailures).toBe(1);
    capacityFor8 = true;
    advanceClock(30_000);
    return false;
  };
  const result = await reconcilerWithRetryDelay((pass) => pass(takeRequest));
  expect(result?.outcomes).toEqual({ 557: "launched" });
  expect(polls).toBe(2);
  expect(launchedFor()).toEqual([["ec2"], ["ec2", "cpu=8"]]);
});

test("reconciler alerts once when launches keep failing", async () => {
  queuedRow(558, ["ec2"]);
  githubJob("example-org/app", 558);
  ghRoutes["DELETE /orgs/example-org/actions/runners/1001"] = { status: 204 };
  ec2Handler = ec2With({ fleet: "no-capacity" });

  // Each invocation runs up to 6 passes, so two invocations fail 12 times.
  for (const failures of [6, 12]) {
    expect((await reconciler()).outcomes).toEqual({ 558: "will retry" });
    expect(table.get(558)).toMatchObject({ status: "queued", launchFailures: failures });
  }
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]!.Message).toContain("Failed 10 times");
  // Each failed launch removed its registration, so it never counts as available.
  expect(ghCalls.filter((c) => c.key === "DELETE /orgs/example-org/actions/runners/1001")).toHaveLength(12);
});

// The event an EventBridge schedule rule sends.
const scheduled = { source: "aws.events", "detail-type": "Scheduled Event" };
const repository = (name: string, { isPrivate = true, archived = false } = {}) => ({
  full_name: `example-org/${name}`,
  private: isPrivate,
  archived,
  disabled: false,
});

// A workflow run as GitHub lists it. A re-run starts later than the run was created.
const workflowRun = (id: number, createdHoursAgo = 0, startedHoursAgo = createdHoursAgo) => ({
  id,
  created_at: new Date(Date.now() - createdHoursAgo * 3600_000).toISOString(),
  run_started_at: new Date(Date.now() - startedHoursAgo * 3600_000).toISOString(),
});

test("scheduled reconcile records queued jobs whose webhook never arrived, and launches for them", async () => {
  ghRoutes["GET /installation/repositories"] = {
    body: {
      total_count: 3,
      repositories: [repository("monorepo"), repository("site", { isPrivate: false }), repository("old", { archived: true })],
    },
  };
  // The stub ignores the query string, so this run is listed as both queued
  // and in_progress, the way a run that changes status between the two
  // requests would be.
  ghRoutes["GET /repos/example-org/monorepo/actions/runs"] = { body: { total_count: 1, workflow_runs: [workflowRun(900)] } };
  ghRoutes["GET /repos/example-org/monorepo/actions/runs/900/jobs"] = {
    body: {
      total_count: 4,
      jobs: [
        { id: 701, run_id: 900, status: "queued", labels: ["ec2", "cpu=4"] },
        { id: 702, run_id: 900, status: "queued", labels: ["ubuntu-latest"] },
        { id: 703, run_id: 900, status: "in_progress", labels: ["ec2"] },
        // Started on a runner; GitHub's job list has not caught up yet.
        { id: 704, run_id: 900, status: "queued", labels: ["ec2"] },
      ],
    },
  };
  table.set(704, { jobId: 704, repo: "example-org/monorepo", runId: 900, labels: ["ec2"], status: "done" });
  githubJob("example-org/monorepo", 701);

  expect((await reconciler(scheduled)).outcomes).toEqual({ 701: "launched" });
  expect(table.get(701)).toMatchObject({ repo: "example-org/monorepo", runId: 900, labels: ["ec2", "cpu=4"], status: "queued" });
  expect(table.has(702)).toBe(false);
  expect(table.has(703)).toBe(false);
  expect(table.get(704)?.status).toBe("done");

  const runLists = ghCalls.filter((c) => c.key === "GET /repos/example-org/monorepo/actions/runs").map((c) => new URLSearchParams(c.search));
  expect(runLists.map((q) => q.get("status") ?? "").sort((a, b) => a.localeCompare(b))).toEqual(["in_progress", "queued"]);
  // The run's jobs are listed once, and public and archived repositories are skipped.
  expect(ghCalls.filter((c) => c.key === "GET /repos/example-org/monorepo/actions/runs/900/jobs")).toHaveLength(1);
  expect(ghCalls.some((c) => c.key.startsWith("GET /repos/example-org/site/") || c.key.startsWith("GET /repos/example-org/old/"))).toBe(false);
});

test("reconcile invoked by the webhook does not query GitHub for queued jobs", async () => {
  await reconciler();
  expect(ghCalls.some((c) => c.key === "GET /installation/repositories")).toBe(false);
});

test("a failed backfill still reconciles recorded jobs, then fails the invocation", async () => {
  // GET /installation/repositories has no route, so GitHub answers 500.
  queuedRow(555, ["ec2"]);
  githubJob("example-org/app", 555);
  await expect(reconcilerHandler(scheduled)).rejects.toThrow("no route for GET /installation/repositories");
  expect(fleetCalls()).toHaveLength(1);
  expect(table.get(555)?.status).toBe("queued");
});

// The backfill in the scheduled reconcile above, for one repository whose run has one queued ec2 job.
function backfillRoutes() {
  ghRoutes["GET /installation/repositories"] = { body: { total_count: 1, repositories: [repository("monorepo")] } };
  ghRoutes["GET /repos/example-org/monorepo/actions/runs"] = { body: { total_count: 1, workflow_runs: [workflowRun(900)] } };
  ghRoutes["GET /repos/example-org/monorepo/actions/runs/900/jobs"] = {
    body: { total_count: 1, jobs: [{ id: 701, run_id: 900, status: "queued", labels: ["ec2"] }] },
  };
  githubJob("example-org/monorepo", 701);
}
const secondaryRateLimit = (retryAfter: string): Route => ({
  status: 403,
  headers: { "retry-after": retryAfter },
  body: { message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." },
});
const callsTo = (key: string) => ghCalls.filter((c) => c.key === key).length;

test("backfill finds jobs of a re-run of an old workflow run, and skips a run left queued for days", async () => {
  backfillRoutes();
  ghRoutes["GET /repos/example-org/monorepo/actions/runs"] = {
    body: {
      total_count: 2,
      workflow_runs: [workflowRun(900, 240, 1), workflowRun(901, 240)],
    },
  };
  ghRoutes["GET /repos/example-org/monorepo/actions/runs/901/jobs"] = {
    body: { total_count: 1, jobs: [{ id: 702, run_id: 901, status: "queued", labels: ["ec2"] }] },
  };
  expect((await reconciler(scheduled)).outcomes).toEqual({ 701: "launched" });
  expect(table.has(702)).toBe(false);
});

test("backfill retries a GitHub server error", async () => {
  backfillRoutes();
  const jobsList = "GET /repos/example-org/monorepo/actions/runs/900/jobs";
  ghRoutes[jobsList] = [
    { status: 502, body: { message: "Server Error" } },
    { status: 503, body: { message: "Unavailable" } },
    ghRoutes[jobsList] as Route,
  ];

  expect((await reconciler(scheduled)).outcomes).toEqual({ 701: "launched" });
  expect(callsTo(jobsList)).toBe(3);
});

test("backfill waits out a short secondary rate limit and gives up on a long one", async () => {
  backfillRoutes();
  const repoList = "GET /installation/repositories";
  ghRoutes[repoList] = [secondaryRateLimit("5"), ghRoutes[repoList] as Route];
  expect((await reconciler(scheduled)).outcomes).toEqual({ 701: "launched" });
  expect(callsTo(repoList)).toBe(2);

  ghCalls = [];
  table.delete(701);
  ghRoutes[repoList] = secondaryRateLimit("120");
  await expect(reconcilerHandler(scheduled)).rejects.toThrow("secondary rate limit");
  expect(callsTo(repoList)).toBe(1);
});

test("backfill records other repositories' jobs when one repository fails, then fails the invocation", async () => {
  backfillRoutes();
  ghRoutes["GET /installation/repositories"] = { body: { total_count: 2, repositories: [repository("broken"), repository("monorepo")] } };
  // No route for broken's run list, so GitHub keeps answering 500.
  await expect(reconcilerHandler(scheduled)).rejects.toThrow(/Backfill failed for 1 of 2 repositories: example-org\/broken: /);
  expect(table.get(701)?.status).toBe("queued");
  expect(fleetCalls()).toHaveLength(1);
});

test("backfill skips a repository that answers 404", async () => {
  backfillRoutes();
  ghRoutes["GET /installation/repositories"] = { body: { total_count: 2, repositories: [repository("gone"), repository("monorepo")] } };
  ghRoutes["GET /repos/example-org/gone/actions/runs"] = { status: 404, body: { message: "Not Found" } };
  expect((await reconciler(scheduled)).outcomes).toEqual({ 701: "launched" });
  // A 404 is not retried.
  expect(callsTo("GET /repos/example-org/gone/actions/runs")).toBe(2);
});

test("a GitHub client error is not retried", async () => {
  queuedRow(555, ["ec2"]);
  ghRoutes["GET /repos/example-org/app/actions/jobs/555"] = { status: 403, body: { message: "Resource not accessible by integration" } };
  expect((await reconciler()).outcomes).toEqual({ 555: "error" });
  // One lookup in each of the invocation's six passes.
  expect(callsTo("GET /repos/example-org/app/actions/jobs/555")).toBe(6);
});

test("janitor terminates idle and expired instances and removes stale registrations", async () => {
  const name = (jobId: number, minutesAgo = 60) => runnerName(PREFIX, jobId, Date.now() - minutesAgo * 60_000);
  const [young, busy, idle, old, gone, launching, orphaned] = [name(1, 3), name(2), name(3), name(4, 400), name(5), name(6, 1), name(7, 30)];
  ec2Handler = (cmd) => {
    if (cmd === "DescribeInstancesCommand")
      return {
        Reservations: [
          {
            Instances: [
              // booting, too young to judge
              instance("i-young", "running", 3, young),
              // old and busy: keep
              instance("i-busy", "running", 60, busy),
              // old and never picked up a job: terminate
              instance("i-idle", "running", 30, idle),
              // past max lifetime even though busy: terminate
              instance("i-old", "running", 400, old),
              // already terminated; its registration is stale
              instance("i-gone", "terminated", 50, gone),
            ],
          },
        ],
      };
    if (cmd === "DescribeLaunchTemplateVersionsCommand")
      return {
        LaunchTemplateVersions: [
          { VersionNumber: 1, DefaultVersion: true, CreateTime: new Date(0) },
          { VersionNumber: 9, VersionDescription: name(9), CreateTime: new Date(Date.now() - 2 * 3600_000) },
        ],
      };
    return {};
  };
  ghRoutes["GET /orgs/example-org/actions/runners"] = {
    body: {
      total_count: 8,
      runners: [
        registration(1, young, ["ec2"]),
        registration(2, busy, ["ec2"], true),
        registration(3, idle, ["ec2"]),
        registration(4, old, ["ec2"], true),
        registration(5, gone, ["ec2"]),
        // registered a minute ago, instance not visible yet: leave alone
        registration(6, launching, ["ec2"]),
        // registered 30 minutes ago and never got an instance: stale
        registration(7, orphaned, ["ec2"]),
        registration(8, "other-runner", ["ec2"]),
      ],
    },
  };
  for (const id of [3, 5, 7]) ghRoutes[`DELETE /orgs/example-org/actions/runners/${id}`] = { status: 204 };

  queuedRow(3, ["ec2"]);
  queuedRow(4, ["ec2"]);
  const result = await janitor();
  expect(result.terminated.sort()).toEqual(["i-idle", "i-old"]);
  // Only the idle runner counts against its job; i-old was busy past its lifetime.
  expect(table.get(3)?.idleRunners).toBe(1);
  expect(table.get(4)?.idleRunners).toBe(0);
  expect(result.removedRunners.sort()).toEqual([idle, gone, orphaned].sort());
  expect(result.deletedVersions).toEqual(["9"]);
  const ended = awsCalls.filter((c) => c.name === "TerminateInstancesCommand").flatMap((c) => c.input.InstanceIds);
  expect(new Set(ended)).toEqual(new Set(["i-idle", "i-old"]));
});

// A runner launched for job 3 half an hour ago, past IdleMinutes, with its instance still running.
function idleRunner() {
  const name = runnerName(PREFIX, 3, Date.now() - 30 * 60_000);
  ec2Handler = ec2With({ instances: [instance("i-3", "running", 30, name)] });
  queuedRow(3, ["ec2"]);
  return name;
}

test("janitor keeps a busy runner that the paginated runner list missed", async () => {
  unlisted = [registration(3, idleRunner(), ["ec2"], true)];
  expect((await janitor()).terminated).toEqual([]);
  expect(table.get(3)?.idleRunners).toBe(0);
});

test.each([
  ["GitHub refuses to delete it because it took a job", 422],
  ["the app loses access before it is deleted", 404],
])("janitor keeps an idle runner when %s", async (_, status) => {
  const name = idleRunner();
  ghRoutes["GET /orgs/example-org/actions/runners"] = { body: { total_count: 1, runners: [registration(3, name, ["ec2"])] } };
  ghRoutes["DELETE /orgs/example-org/actions/runners/3"] = { status, body: { message: "refused" } };
  const result = await janitor();
  expect(result).toMatchObject({ terminated: [], removedRunners: [] });
  expect(table.get(3)?.idleRunners).toBe(0);
});

test("janitor keeps a runner when GitHub answers the lookup by name with 404", async () => {
  unlisted = [registration(3, idleRunner(), ["ec2"], true)];
  // The app loses access between reading the list and looking the runner up.
  ghRoutes["GET /orgs/example-org/actions/runners"] = [{ body: { total_count: 0, runners: [] } }, { status: 404, body: { message: "Not Found" } }];
  expect((await janitor()).terminated).toEqual([]);
});

test("janitor terminates an old instance whose runner GitHub does not know", async () => {
  idleRunner();
  expect((await janitor()).terminated).toEqual(["i-3"]);
});

test("janitor terminates and counts the remaining idle runners when one fails to terminate, then reports the failure", async () => {
  const idle = (jobId: number) => instance(`i-${jobId}`, "running", 30, runnerName(PREFIX, jobId, Date.now() - 30 * 60_000));
  const working = ec2With({ instances: [idle(3), idle(4)] });
  ec2Handler = (name, input) => {
    if (name === "TerminateInstancesCommand" && input.InstanceIds.includes("i-3")) throw new Error("EC2 is unavailable");
    return working(name, input);
  };
  queuedRow(3, ["ec2"]);
  queuedRow(4, ["ec2"]);
  await expect(janitor()).rejects.toThrow("i-3: EC2 is unavailable");
  expect(table.get(3)?.idleRunners).toBe(0);
  expect(table.get(4)?.idleRunners).toBe(1);
});

// ---- MicroVM runners ----

// A JIT config as GitHub encodes it: base64 of a JSON document.
const MICROVM_JIT = Buffer.from(JSON.stringify({ ".runner": "settings", ".credentials_rsaparams": "key" })).toString("base64");
const runMicrovmCalls = () => awsCalls.filter((c) => c.name === "RunMicrovmCommand");
const terminatedMicrovms = () => awsCalls.filter((c) => c.name === "TerminateMicrovmCommand").map((c) => c.input.microvmIdentifier);

test("webhook records a queued microvm job and rejects microvm labels that can never launch", async () => {
  expect((await webhook(delivery("workflow_job", jobEvent("queued", ["microvm"])))).statusCode).toBe(202);
  expect(table.get(555)).toMatchObject({ labels: ["microvm"], status: "queued" });

  for (const [id, labels, message] of [
    [700, ["ec2", "microvm"], "not both"],
    [701, ["microvm", "cpu=4"], "cpu=4 applies only to ec2 jobs"],
  ] as const) {
    const res = await webhook(delivery("workflow_job", jobEvent("queued", [...labels], { id })));
    expect(res.statusCode).toBe(200);
    expect(table.has(id)).toBe(false);
    expect(alerts().at(-1)!.Message).toContain(message);
  }
});

test("reconciler launches a MicroVM runner for a microvm job and labels its registration with the MicroVM", async () => {
  ghRoutes["POST /orgs/example-org/actions/runners/generate-jitconfig"] = {
    status: 201,
    body: { runner: { id: 1001, name: "registered" }, encoded_jit_config: MICROVM_JIT },
  };
  queuedRow(555, ["microvm"]);
  githubJob("example-org/app", 555);

  const result = await reconciler();
  expect(result.outcomes).toEqual({ 555: "launched" });
  expect(fleetCalls()).toHaveLength(0);

  const jit = ghCalls.find((c) => c.key.endsWith("generate-jitconfig"))!;
  expect(jit.body).toMatchObject({ name: expect.stringMatching(/^ec2-runners-555-[0-9a-z]+$/), labels: ["microvm"] });
  const run = runMicrovmCalls()[0]!.input;
  expect(run).toMatchObject({
    imageIdentifier: process.env.MICROVM_IMAGE_ARN,
    executionRoleArn: process.env.MICROVM_EXECUTION_ROLE_ARN,
    maximumDurationInSeconds: 360 * 60,
    ingressNetworkConnectors: ["arn:aws:lambda:us-west-2:aws:network-connector:aws-network-connector:NO_INGRESS"],
    egressNetworkConnectors: ["arn:aws:lambda:us-west-2:aws:network-connector:aws-network-connector:INTERNET_EGRESS"],
  });
  expect(run.idlePolicy).toBeUndefined();
  // The payload is the gzipped JIT config, which the hook server unpacks.
  expect(gunzipSync(Buffer.from(run.runHookPayload, "base64")).toString("base64")).toBe(MICROVM_JIT);
  const label = ghCalls.find((c) => c.key === "POST /orgs/example-org/actions/runners/1001/labels")!;
  expect(label.body).toEqual({ labels: ["microvm-id=microvm-1"] });
});

test("reconciler launches an EC2 runner for a microvm job when no MicroVM launches", async () => {
  microvmHandler = microvmsWith({
    run: () => {
      throw new ServiceQuotaExceededException({ message: "Max allocated ARM_64 MicroVM memory exceeded", $metadata: {} });
    },
  });
  ghRoutes["DELETE /orgs/example-org/actions/runners/1001"] = { status: 204 };
  queuedRow(555, ["microvm"]);
  githubJob("example-org/app", 555);

  const result = await reconciler();
  expect(result.outcomes).toEqual({ 555: "launched" });
  // The MicroVM's registration is removed, and a second one carries the EC2 runner.
  expect(ghCalls.filter((c) => c.key.endsWith("generate-jitconfig"))).toHaveLength(2);
  expect(ghCalls.some((c) => c.key === "DELETE /orgs/example-org/actions/runners/1001")).toBe(true);
  expect(fleetCalls()).toHaveLength(1);
  // The EC2 runner is ARM64, like the MicroVM the job asked for.
  expect(awsCalls.find((c) => c.name === "CreateLaunchTemplateVersionCommand")!.input.LaunchTemplateData.ImageId).toBe("ami-arm64");
  // The EC2 runner has the job's labels, so it can take the microvm job.
  expect(ghCalls.filter((c) => c.key.endsWith("generate-jitconfig"))[1]!.body.labels).toEqual(["microvm"]);
});

test("a microvm job outlives a missing fallback image and gets a MicroVM once one launches", async () => {
  const working = ec2With();
  ec2Handler = (name, input) => (name === "DescribeImagesCommand" ? { Images: [] } : working(name, input));
  const available = microvmHandler;
  microvmHandler = microvmsWith({
    run: () => {
      throw new ServiceQuotaExceededException({ message: "Max allocated ARM_64 MicroVM memory exceeded", $metadata: {} });
    },
  });
  ghRoutes["DELETE /orgs/example-org/actions/runners/1001"] = { status: 204 };
  // The reconciler caches image lookups, and other tests found this image.
  advanceClock(60 * 60_000);
  queuedRow(555, ["microvm"]);
  githubJob("example-org/app", 555);
  expect((await reconciler()).outcomes).toEqual({ 555: "will retry" });

  microvmHandler = available;
  expect((await reconciler()).outcomes).toEqual({ 555: "launched" });
  expect(fleetCalls()).toHaveLength(0);
});

test("reconciler terminates the MicroVM and falls back to EC2 when labelling its registration fails", async () => {
  ghRoutes["POST /orgs/example-org/actions/runners/1001/labels"] = { status: 422, body: { message: "Validation Failed" } };
  ghRoutes["DELETE /orgs/example-org/actions/runners/1001"] = { status: 204 };
  queuedRow(555, ["microvm"]);
  githubJob("example-org/app", 555);

  const result = await reconciler();
  expect(result.outcomes).toEqual({ 555: "launched" });
  expect(terminatedMicrovms()).toEqual(["microvm-1"]);
  expect(fleetCalls()).toHaveLength(1);
});

test.each([422, 404])("reconciler keeps a MicroVM it cannot label when deleting its registration answers %i", async (status) => {
  ghRoutes["POST /orgs/example-org/actions/runners/1001/labels"] = { status: 422, body: { message: "Validation Failed" } };
  ghRoutes["DELETE /orgs/example-org/actions/runners/1001"] = { status, body: { message: "refused" } };
  queuedRow(555, ["microvm"]);
  githubJob("example-org/app", 555);

  expect((await reconciler()).outcomes).toEqual({ 555: "launched" });
  expect(terminatedMicrovms()).toEqual([]);
  expect(fleetCalls()).toHaveLength(0);
});

test("reconciler counts an idle MicroVM runner in the pool and retires it once its job is gone", async () => {
  const own = runnerName(PREFIX, 555);
  const spare = runnerName(PREFIX, 600);
  ghRoutes["GET /orgs/example-org/actions/runners"] = {
    body: {
      total_count: 2,
      runners: [registration(1, own, ["microvm", "microvm-id=microvm-a"]), registration(2, spare, ["microvm", "microvm-id=microvm-b"])],
    },
  };
  ghRoutes["DELETE /orgs/example-org/actions/runners/2"] = { status: 204 };
  microvmHandler = microvmsWith({
    microvms: { "microvm-a": { state: "RUNNING", startedMinutesAgo: 1 }, "microvm-b": { state: "RUNNING", startedMinutesAgo: 1 } },
  });
  queuedRow(555, ["microvm"]);

  const result = await reconciler();
  // Job 555's own MicroVM covers it. Job 600 no longer waits, so its MicroVM goes.
  expect(result).toMatchObject({ queued: 1, available: 2, outcomes: {}, retired: [spare] });
  expect(runMicrovmCalls()).toHaveLength(0);
  expect(terminatedMicrovms()).toEqual(["microvm-b"]);
});

test("janitor terminates idle MicroVM runners and removes registrations whose MicroVM ended", async () => {
  const name = (jobId: number, minutesAgo: number) => runnerName(PREFIX, jobId, Date.now() - minutesAgo * 60_000);
  const [young, idle, ended, busy] = [name(1, 2), name(2, 30), name(3, 30), name(4, 30)];
  ec2Handler = ec2With({ instances: [] });
  ghRoutes["GET /orgs/example-org/actions/runners"] = {
    body: {
      total_count: 4,
      runners: [
        registration(1, young, ["microvm", "microvm-id=microvm-young"]),
        registration(2, idle, ["microvm", "microvm-id=microvm-idle"]),
        registration(3, ended, ["microvm", "microvm-id=microvm-ended"]),
        // busy runners are not looked up: the MicroVM's maximum duration bounds them
        registration(4, busy, ["microvm", "microvm-id=microvm-busy"], true),
      ],
    },
  };
  for (const id of [2, 3]) ghRoutes[`DELETE /orgs/example-org/actions/runners/${id}`] = { status: 204 };
  microvmHandler = microvmsWith({
    microvms: {
      "microvm-young": { state: "RUNNING", startedMinutesAgo: 2 },
      "microvm-idle": { state: "RUNNING", startedMinutesAgo: 30 },
      "microvm-ended": { state: "TERMINATED", startedMinutesAgo: 30 },
    },
  });
  queuedRow(2, ["microvm"]);

  const result = await janitor();
  expect(result.terminated).toEqual(["microvm-idle"]);
  expect(terminatedMicrovms()).toEqual(["microvm-idle"]);
  expect(awsCalls.some((c) => c.name === "TerminateInstancesCommand")).toBe(false);
  expect(table.get(2)?.idleRunners).toBe(1);
  expect(result.removedRunners.sort()).toEqual([idle, ended].sort());
  expect(awsCalls.filter((c) => c.name === "GetMicrovmCommand").map((c) => c.input.microvmIdentifier)).not.toContain("microvm-busy");
});

test("janitor terminates each idle MicroVM before it deletes the next registration", async () => {
  // Only the registration links to a MicroVM, so stopping between the two steps must strand one MicroVM at most.
  const runners = [1, 2].map((id) => registration(id, runnerName(PREFIX, id, Date.now() - 30 * 60_000), ["microvm", `microvm-id=microvm-${id}`]));
  ghRoutes["GET /orgs/example-org/actions/runners"] = { body: { total_count: 2, runners } };
  const running = { state: "RUNNING", startedMinutesAgo: 30 };
  const working = microvmsWith({ microvms: { "microvm-1": running, "microvm-2": running } });
  const deletedBefore: number[] = [];
  microvmHandler = (name, input) => {
    if (name === "TerminateMicrovmCommand") deletedBefore.push(ghCalls.filter((c) => c.key.startsWith("DELETE ")).length);
    return working(name, input);
  };
  for (const id of [1, 2]) ghRoutes[`DELETE /orgs/example-org/actions/runners/${id}`] = { status: 204 };
  await janitor();
  expect(deletedBefore).toEqual([1, 2]);
});

test("janitor alerts once when the MicroVM image build fails", async () => {
  // The image's latest build failed a minute ago with the inputs the janitor would build now.
  let description = "";
  microvmHandler = (name, input) => {
    if (name === "GetMicrovmImageCommand")
      return { imageArn: process.env.MICROVM_IMAGE_ARN, state: "UPDATE_FAILED", latestFailedImageVersion: "2.0" };
    if (name === "GetMicrovmImageVersionCommand")
      return {
        imageVersion: input.imageVersion,
        description,
        state: "FAILED",
        stateReason: "The container image build failed.",
        updatedAt: new Date(Date.now() - 60_000),
      };
    return {};
  };
  // The first run builds, which records the description a build of these inputs carries.
  const first = await janitor();
  expect(first.microvmImage).toBe("build started");
  description = awsCalls.find((c) => c.name === "UpdateMicrovmImageCommand")!.input.description;

  awsCalls = [];
  const second = await janitor();
  expect(second.microvmImage).toBe("build failed");
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]!.Message).toContain("The container image build failed.");
  expect(awsCalls.some((c) => c.name === "UpdateMicrovmImageCommand")).toBe(false);
});
