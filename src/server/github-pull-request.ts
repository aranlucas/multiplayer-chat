import { textOrFallback } from "../shared/text-fallback";
import { z } from "zod";
import { jsonValueSchema } from "../shared/json-value";
import type { WorkspaceChange } from "../shared/workspace-change";

interface PullRequestInput {
  login: string;
  roomID: string;
  repository: string;
  baseBranch: string;
  baseCommitSHA: string;
  changes: WorkspaceChange[];
  title: string;
  body: string;
}

export interface PullRequestResult {
  number: number;
  url: string;
  branch: string;
  repository: string;
  writeRepository: string;
  commitSHA: string;
}

export interface ExistingPullRequest {
  number: number;
  url: string;
  branch: string;
  writeRepository: string;
  headSHA: string;
}

interface DeploymentObservation {
  status: "waiting" | "building" | "ready" | "failed";
  environmentURL?: string;
  environment?: string;
  deploymentID?: string;
  failure?: string;
}

interface RepositoryResponse {
  name: string;
  full_name: string;
  permissions?: { push?: boolean };
  parent?: { full_name: string };
}

interface GitCommitResponse {
  sha: string;
  tree: { sha: string };
}

const repositorySchema = z.object({
  name: z.string(),
  full_name: z.string(),
  permissions: z.object({ push: z.boolean().optional() }).optional(),
  parent: z.object({ full_name: z.string() }).optional(),
});

const shaSchema = z.object({ sha: z.string() });

const treeSchema = z.object({
  truncated: z.boolean(),
  tree: z.array(shaSchema.extend({ path: z.string(), mode: z.string() })),
});

const commitSchema = shaSchema.extend({ tree: shaSchema });

const refSchema = z.object({ object: shaSchema });

const pullSchema = z.object({ number: z.number(), html_url: z.string() });

const pullStateSchema = z.object({ state: z.enum(["open", "closed"]) });
const publicPullSchema = pullStateSchema.extend({ merged: z.boolean() });

const deploymentsSchema = z.array(z.object({ id: z.number(), environment: z.string().optional() }));

const statusesSchema = z.array(
  z.object({
    id: z.number(),
    state: z.string(),
    environment_url: z.string().optional(),
    description: z.string().optional(),
  }),
);

const API_VERSION = "2026-03-10";

// Public workspace repositories remain readable after the deployment credential expires.
export async function publicPullRequestState(repository: string, number: number) {
  const response = await fetch(`https://api.github.com/repos/${repository}/pulls/${number}`, {
    headers: { "User-Agent": "relay-multiplayer-agent", "X-GitHub-Api-Version": API_VERSION },
    signal: AbortSignal.timeout(5000),
  });

  if (!response.ok) {
    return null;
  }

  const pull = publicPullSchema.parse(await response.json());

  return pull.merged ? ("merged" as const) : pull.state;
}

export class GitHubPullRequestClient {
  constructor(
    private readonly accessToken: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async publish(input: PullRequestInput, saved?: ExistingPullRequest): Promise<PullRequestResult> {
    if (!input.changes.length) {
      throw new Error("There are no shared workspace changes to put in a pull request");
    }

    const baseRepository = await this.request(repositorySchema, `/repos/${input.repository}`);

    const existing = saved ? await this.reusablePullRequest(input.repository, saved) : undefined;

    const writeRepository =
      existing?.writeRepository ??
      (baseRepository.permissions?.push
        ? baseRepository.full_name
        : await this.ensureFork(input.login, baseRepository));

    const baseCommit = await this.waitForCommit(writeRepository, input.baseCommitSHA);

    const tree = await this.createTree(writeRepository, baseCommit.tree.sha, input.changes);

    const parentSHA = existing?.headSHA ?? input.baseCommitSHA;

    const commit = await this.request(shaSchema, `/repos/${writeRepository}/git/commits`, {
      method: "POST",
      body: JSON.stringify({
        message: input.title,
        tree: tree.sha,
        parents: [parentSHA],
      }),
    });

    const branch = existing?.branch ?? branchName(input.roomID);

    if (existing) {
      await this.request(
        jsonValueSchema,
        `/repos/${writeRepository}/git/refs/heads/${refPath(branch)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ sha: commit.sha, force: false }),
        },
      );
    } else {
      await this.request(jsonValueSchema, `/repos/${writeRepository}/git/refs`, {
        method: "POST",
        body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }),
      });
    }

    const pull = existing
      ? { number: existing.number, html_url: existing.url }
      : await this.request(pullSchema, `/repos/${input.repository}/pulls`, {
          method: "POST",
          body: JSON.stringify({
            title: input.title,
            body: input.body,
            base: input.baseBranch,
            head:
              writeRepository === baseRepository.full_name ? branch : `${input.login}:${branch}`,
          }),
        });

    return {
      number: pull.number,
      url: pull.html_url,
      branch,
      repository: input.repository,
      writeRepository,
      commitSHA: commit.sha,
    };
  }

  async findDeployment(repository: string, commitSHA: string): Promise<DeploymentObservation> {
    const deployments = await this.request(
      deploymentsSchema,
      `/repos/${repository}/deployments?sha=${encodeURIComponent(commitSHA)}&per_page=20`,
    );

    if (!deployments.length) {
      return { status: "waiting" };
    }

    for (const deployment of deployments) {
      // eslint-disable-next-line no-await-in-loop -- The first deployment with a status wins; do not fetch older deployments unnecessarily.
      const statuses = await this.request(
        statusesSchema,
        `/repos/${repository}/deployments/${deployment.id}/statuses?per_page=20`,
      );

      const latest = statuses[0];

      if (!latest) {
        continue;
      }

      if (latest.state === "success" && latest.environment_url) {
        return {
          status: "ready",
          environmentURL: latest.environment_url,
          environment: deployment.environment,
          deploymentID: String(deployment.id),
        };
      }

      if (latest.state === "failure" || latest.state === "error" || latest.state === "inactive") {
        return {
          status: "failed",
          environment: deployment.environment,
          deploymentID: String(deployment.id),
          failure: textOrFallback(latest.description, `Deployment ${latest.state}`),
        };
      }

      return {
        status: "building",
        environment: deployment.environment,
        deploymentID: String(deployment.id),
      };
    }

    return { status: "waiting" };
  }

  /**
   * A saved pull request receives new revisions only while it is open and its
   * branch still exists; otherwise the room's changes need a new pull request.
   */
  private async reusablePullRequest(
    repository: string,
    saved: ExistingPullRequest,
  ): Promise<ExistingPullRequest | undefined> {
    const pull = await this.request(
      pullStateSchema,
      `/repos/${repository}/pulls/${saved.number}`,
      {},
      true,
    );

    if (pull?.state !== "open") {
      return undefined;
    }

    const remote = await this.request(
      refSchema,
      `/repos/${saved.writeRepository}/git/ref/heads/${refPath(saved.branch)}`,
      {},
      true,
    );

    if (!remote) {
      return undefined;
    }

    if (remote.object.sha !== saved.headSHA) {
      throw new Error(
        `Pull request branch moved from ${saved.headSHA.slice(0, 12)} to ${remote.object.sha.slice(0, 12)}; refresh the room before publishing`,
      );
    }

    return saved;
  }

  private async ensureFork(login: string, base: RepositoryResponse): Promise<string> {
    const forkName = `${login}/${base.name}`;
    const existing = await this.request(repositorySchema, `/repos/${forkName}`, {}, true);

    if (existing) {
      if (existing.full_name !== forkName || existing.parent?.full_name !== base.full_name) {
        throw new Error(
          `GitHub repository ${forkName} exists but is not a fork of ${base.full_name}`,
        );
      }

      return forkName;
    }

    await this.request(jsonValueSchema, `/repos/${base.full_name}/forks`, {
      method: "POST",
      body: JSON.stringify({ default_branch_only: false }),
    });

    return forkName;
  }

  private async createTree(
    writeRepository: string,
    baseTreeSHA: string,
    changes: WorkspaceChange[],
  ) {
    const readTree = (sha: string, recursive = true) =>
      this.request(
        treeSchema,
        `/repos/${writeRepository}/git/trees/${sha}${recursive ? "?recursive=1" : ""}`,
      );

    const base = await readTree(baseTreeSHA);
    const entries = new Map(base.tree.map((entry) => [entry.path, entry]));
    const subtrees = new Map<string, ReturnType<typeof readTree>>();

    const modes = await Promise.all(
      changes.map(async (change) => {
        let mode = entries.get(change.path)?.mode;

        if (!mode && base.truncated) {
          // Bound fallback to one subtree per missing path. Never guess a mode from incomplete data.
          const parts = change.path.split("/");
          parts.pop();

          while (parts.length && !entries.has(parts.join("/"))) {
            parts.pop();
          }

          const directory = parts.join("/");
          const parent = entries.get(directory);

          if (directory && parent?.mode !== "040000") {
            throw new Error(`Incomplete Git tree for ${change.path}`);
          }

          const sha = parent?.sha ?? baseTreeSHA;
          const lookup = subtrees.get(sha) ?? readTree(sha, Boolean(parent));
          subtrees.set(sha, lookup);
          const subtree = await lookup;
          const relative = directory ? change.path.slice(directory.length + 1) : change.path;
          mode = subtree.tree.find((entry) => entry.path === relative)?.mode;

          if (
            !mode &&
            (subtree.truncated ||
              (!parent && subtree.tree.some((entry) => relative.startsWith(entry.path + "/"))))
          ) {
            throw new Error(`Incomplete Git tree for ${change.path}`);
          }
        }

        if (mode && mode !== "100755" && mode !== "100644") {
          throw new Error(`Unsupported Git mode ${mode} for ${change.path}`);
        }

        return mode ?? (change.executable ? "100755" : "100644");
      }),
    );

    const blobs = await Promise.all(
      changes.map(async (change) => {
        if (change.content === null) {
          return { path: change.path, sha: null };
        }

        return {
          path: change.path,
          sha: (
            await this.request(shaSchema, `/repos/${writeRepository}/git/blobs`, {
              method: "POST",
              body: JSON.stringify({
                content: change.content,
                encoding: "utf-8",
              }),
            })
          ).sha,
        };
      }),
    );

    return this.request(shaSchema, `/repos/${writeRepository}/git/trees`, {
      method: "POST",
      body: JSON.stringify({
        base_tree: baseTreeSHA,
        tree: blobs.map((blob, index) => ({
          path: blob.path,
          mode: modes[index],
          type: "blob",
          sha: blob.sha,
        })),
      }),
    });
  }

  private async waitForCommit(repository: string, sha: string): Promise<GitCommitResponse> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- Poll for fork replication after each completed request and backoff.
      const commit = await this.request(
        commitSchema,
        `/repos/${repository}/git/commits/${sha}`,
        {},
        true,
      );

      if (commit) {
        return commit;
      }

      // eslint-disable-next-line no-await-in-loop -- Delay the next replication poll until this attempt has completed.
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(250 * 2 ** attempt, 2_000));
      });
    }

    throw new Error(`GitHub fork did not make commit ${sha.slice(0, 12)} available in time`);
  }

  private async request<T>(schema: z.ZodType<T>, path: string, init?: RequestInit): Promise<T>;
  private async request<T>(
    schema: z.ZodType<T>,
    path: string,
    init: RequestInit,
    allowNotFound: true,
  ): Promise<T | undefined>;
  private async request<T>(
    schema: z.ZodType<T>,
    path: string,
    init: RequestInit = {},
    allowNotFound = false,
  ): Promise<T | undefined> {
    const headers = new Headers({
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": "relay-multiplayer-agent",
      "X-GitHub-Api-Version": API_VERSION,
    });

    for (const [name, value] of new Headers(init.headers)) {
      headers.set(name, value);
    }

    const response = await this.fetcher.call(globalThis, `https://api.github.com${path}`, {
      ...init,
      headers,
    });

    if (allowNotFound && response.status === 404) {
      return undefined;
    }

    const value: unknown = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(
        z.object({ message: z.string() }).safeParse(value).data?.message ??
          `GitHub API request failed (${response.status})`,
      );
    }

    return schema.parse(value);
  }
}

function branchName(roomID: string): string {
  const room = roomID
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")
    .replaceAll(/-+/g, "-")
    .slice(0, 64);

  return `relay/${room || "session"}--${Date.now().toString(36)}`;
}

function refPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}
