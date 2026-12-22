// The GitHub App credentials in Secrets Manager, and the GitHub client built
// from them. The credentials are read again every few minutes, so a rotated
// webhook secret or private key takes effect without a deploy.

import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import * as z from "zod";
import { GitHubClient } from "./github.ts";
import { errorMessage, log } from "./log.ts";

const secrets = new SecretsManagerClient({});

// A value the deploy left as the template's "REPLACE_ME" placeholder.
const filledIn = z
  .string()
  .min(1)
  .refine((s) => !s.startsWith("REPLACE"), "still the REPLACE_ME placeholder");

// The JSON stored in the GitHub App secret. See docs/setup.md, step 3.
const AppSecret = z.object({
  appId: z.union([z.string(), z.int()]).transform(String).pipe(filledIn),
  privateKey: filledIn,
  webhookSecret: filledIn,
});
type AppSecret = z.infer<typeof AppSecret>;

// How long a Lambda execution environment uses the credentials it read.
const SECRET_CACHE_MS = 5 * 60_000;

let cachedSecret: { secret: AppSecret; at: number } | undefined;
export async function loadSecret(secretArn: string): Promise<AppSecret> {
  if (cachedSecret && Date.now() - cachedSecret.at < SECRET_CACHE_MS) return cachedSecret.secret;
  try {
    cachedSecret = { secret: await readSecret(secretArn), at: Date.now() };
  } catch (err) {
    // Credentials that worked a few minutes ago most likely still do, so a
    // failed read keeps them, and the next call reads the secret again.
    if (!cachedSecret) throw err;
    log("failed to refresh the GitHub App secret, using the cached one", { error: errorMessage(err) });
  }
  return cachedSecret.secret;
}

async function readSecret(secretArn: string): Promise<AppSecret> {
  const res = await secrets.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const parsed = AppSecret.safeParse(JSON.parse(res.SecretString ?? "{}"));
  if (!parsed.success) {
    throw new Error(`Secret ${secretArn} is incomplete. See docs/setup.md, step 3.\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

// The client holds an installation token, so it is kept until the app's
// credentials change.
let cachedGitHub: { client: GitHubClient; appId: string; privateKey: string } | undefined;
export async function github({
  SECRET_ARN,
  GITHUB_ORG,
  GITHUB_SECOND_MS,
}: {
  SECRET_ARN: string;
  GITHUB_ORG: string;
  GITHUB_SECOND_MS: number;
}): Promise<GitHubClient> {
  const { appId, privateKey } = await loadSecret(SECRET_ARN);
  if (cachedGitHub?.appId !== appId || cachedGitHub.privateKey !== privateKey) {
    cachedGitHub = { client: new GitHubClient({ appId, privateKey, org: GITHUB_ORG, secondMs: GITHUB_SECOND_MS }), appId, privateKey };
  }
  return cachedGitHub.client;
}
