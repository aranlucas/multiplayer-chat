import { RoomBroadcasts } from "./room-broadcasts";
import { recordStreamPart } from "./stream-history";
import { validatePreviewURL, verifyPreview } from "./preview-readiness";
import { cloudflarePreviewLookup } from "./cloudflare-preview";
import {
  handoffClientStateSchema,
  handoffParticipantSchema,
  validateHandoffClientState,
  type HandoffClientState,
  type HandoffParticipant,
} from "../shared/handoff";
import {
  migrateRoomSchema,
  hideRelayTablesForOpenCodeBootstrap,
  releaseSettledGitHubCredential,
  restoreRelayTables,
} from "./room-schema";
import {
  DEMO_READ_ONLY_NOTICE,
  LIVE_PROMPT_DENIED,
  participantRole,
  rejectedSocket,
  roomCapabilities,
  roomMode,
  sameHost,
  viewerIdentity,
  requestViewer,
  type RoomAdmission,
  type RoomMode,
} from "./room-access";
import { textOrFallback } from "../shared/text-fallback";
import { z } from "zod";
import type { RoomStorage } from "./storage";
import {
  jsonRecord,
  jsonRecordSchema,
  type JsonRecord,
  type JsonValue,
} from "../shared/json-value";
import { textValue } from "../shared/text-value";
import type { OpenCodeWorkerd } from "@opencode/sdk/workerd";
import type { WorkspaceChange } from "../shared/workspace-change";
import {
  actorSchema,
  DEFAULT_BRANCH,
  DEFAULT_REPOSITORY,
  DEMO_ROOM_ID,
  PARTICIPANT_COLORS,
  SNAPSHOT_DECISION_LIMIT,
  SNAPSHOT_EVENT_LIMIT,
  parseClientMessage,
  requestEnvelopeSchema,
  queuedPrompts,
  type BriefReviewComment,
  type ClientMessage,
  type Participant,
  type ImplementationBrief,
  type PermissionRequest,
  type QueuedPrompt,
  type RoomInfo,
  type RoomDecision,
  type RoomRevision,
  type RoomSnapshot,
  type RoomViewer,
  type ServerMessage,
  type TimelineEvent,
} from "../shared/protocol";
import { InactiveAgentTurnError, TurnCoordinator, type AgentTurn } from "./agent-turn";
import { sessionTitleFromEvent } from "./session-title";
import {
  configuredOpenCodeModels,
  hasLiveOpenCode,
  liveOpenCodeConfigurationError,
  openCodeModelAllowlist,
  roomOpenCodeModel,
  type RoomEnv,
} from "./opencode";
import {
  EmbeddedOpenCodeRunner,
  openCodeHost,
  type EmbeddedTurnResult,
  type NativeRunnerEvent,
} from "./embedded-opencode";
import { drainSimulatedQueue, runSimulatedTurn } from "./simulation-runner";
import { RepositoryWorkspace } from "./workspace";
import { RailwayRoomSandbox } from "./railway-sandbox";
import {
  GitHubPullRequestClient,
  publicPullRequestState,
  type ExistingPullRequest,
  type PullRequestResult,
} from "./github-pull-request";
import { sealGitHubCredential, unsealGitHubCredential } from "./github-auth";

type CreatePullRequestInput = {
  accessToken: string;
  sub: string;
  login: string;
  /** The workspace revision the maintainer reviewed and chose to publish. */
  workspaceRevision: number;
  title?: string;
  body?: string;
};

type CreateRoomInput = { roomID: string; creator?: string };

type RecordDeploymentInput = {
  commitSHA: string;
  status: RoomRevision["status"];
  previewURL?: string;
  provider?: string;
  deploymentID?: string;
  failure?: string;
};

type CreateLocalPreviewInput = {
  previewURL: string;
  commitSHA?: string;
};

type CreateHandoffInput = {
  participant: Pick<HandoffParticipant, "id" | "name">;
  /** The Sidequest subject from the request's session, when the browser sent one. */
  sub?: string;
  clientState?: HandoffClientState;
  currentOrigin: string;
  controlOrigin: string;
};

type HandoffTicket = { url: string; expiresAt: number };

type RedeemHandoffInput = { sub?: string; token: string; targetOrigin: string };

type RedeemedHandoff = {
  participant: HandoffParticipant;
  clientState?: HandoffClientState;
  roomID: string;
};

type ActivateRevisionInput = {
  revisionID: string;
  currentOrigin: string;
};

type SqlCountRow = { count: number };

type OpenCodeCursorRow = { opencode_event_cursor: string | null };

type InsertRevisionInput = {
  workspaceRevision: number;
  commitSHA: string;
  status: RoomRevision["status"];
  previewURL?: string;
  provider?: string;
};

type RevisionSequenceRow = { sequence: number };

type GitHubCredentialRow = { github_credential: string | null };

type PreviewURLRow = { preview_url: string };

type RoomRow = {
  room_id: string;
  title: string;
  repository: string;
  branch: string;
  agent_status: RoomInfo["agentStatus"];
  opencode_model: string | null;
  opencode_session_id: string | null;
  commit_sha: string | null;
  workspace_status: RoomInfo["workspaceStatus"];
  workspace_error: string | null;
  pull_request_url: string | null;
  pull_request_number: number | null;
  pull_request_branch: string | null;
  pull_request_repository: string | null;
  pull_request_head_sha: string | null;
  workspace_revision: number;
  published_workspace_revision: number;
  github_credential: string | null;
  title_auto: number;
  created_by: string | null;
};

// `admitted` marks sockets whose role the server assigned; older client-chosen roles are ignored.
const socketAttachmentSchema = z.object({
  participant: actorSchema,
  admitted: z.literal("sidequest"),
  sessionId: z.string().optional(),
});

interface SocketAttachment {
  participant: Pick<Participant, "id" | "name" | "role" | "color">;
  admitted: "sidequest";
  sessionId?: string;
}

function admittedSocket(socket: Pick<RoomSocket, "deserializeAttachment">) {
  const attachment = socketAttachmentSchema.safeParse(socket.deserializeAttachment());

  return attachment.success ? attachment.data : undefined;
}

interface EventRow {
  [key: string]: string | number | null;
  seq: number;
  id: string;
  kind: TimelineEvent["kind"];
  created_at: number;
  actor_json: string | null;
  payload_json: string;
  queue_status: "pending" | "consumed" | null;
}

interface ParticipantRow {
  [key: string]: string | number | null;
  id: string;
  name: string;
  role: Participant["role"];
  color: string;
  last_seen: number;
}

interface PermissionRow {
  [key: string]: string | number | null;
  id: string;
  session_id: string;
  action: string;
  resources_json: string;
  message: string | null;
  status: PermissionRequest["status"];
  created_at: number;
}

interface BriefRow {
  [key: string]: string | number | null;
  objective: string;
  constraints_json: string;
  validation_json: string;
  updated_at: number | null;
  updated_by_json: string | null;
  revision: number;
  review_status: ImplementationBrief["review"]["status"];
  review_round: number;
  review_started_at: number | null;
  review_started_by_json: string | null;
  review_resolved_at: number | null;
  review_resolved_by_json: string | null;
}

interface BriefReviewCommentRow {
  [key: string]: string | number | null;
  id: string;
  review_round: number;
  text: string;
  actor_json: string;
  created_at: number;
}

interface DecisionRow {
  [key: string]: string | number | null;
  id: string;
  text: string;
  rationale: string | null;
  source_event_id: string | null;
  actor_json: string;
  created_at: number;
}

interface RevisionRow {
  [key: string]: string | number | null;
  id: string;
  sequence: number;
  workspace_revision: number;
  commit_sha: string;
  status: RoomRevision["status"];
  preview_url: string | null;
  provider: string | null;
  deployment_id: string | null;
  failure: string | null;
  created_at: number;
  updated_at: number;
  activated_at: number | null;
}

interface HandoffRow {
  [key: string]: string | number | null;
  token_hash: string;
  target_origin: string;
  participant_json: string;
  expires_at: number;
  used_at: number | null;
}

export type RoomSocket = Pick<
  WebSocket,
  "send" | "close" | "serializeAttachment" | "deserializeAttachment"
>;

export interface RoomContext {
  id: { name?: string };
  storage: RoomStorage & Pick<DurableObjectStorage, "setAlarm">;
  getWebSockets(): RoomSocket[];
  acceptWebSocket(socket: WebSocket): void;
  waitUntil(promise: Promise<void>): void;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

export interface RoomDependencies {
  createHost?: (
    sandbox: RailwayRoomSandbox,
    workspace: RepositoryWorkspace,
  ) => Promise<OpenCodeWorkerd.Interface>;
  runner?: Pick<
    EmbeddedOpenCodeRunner,
    "turn" | "interrupt" | "models" | "replyToForm" | "cancelForm"
  >;
}

const previewTimeout = 15 * 60_000;

function pendingPreview(room: RoomInfo | null) {
  const revision = room?.latestRevision;

  if (
    revision &&
    revision.commitSHA === room?.pullRequestHeadSHA &&
    revision.status !== "ready" &&
    revision.status !== "failed"
  ) {
    return revision;
  }
}

function nextPreviewAlarm(createdAt: number) {
  // Use persisted age so eviction and status updates cannot restart fast polling.
  const now = Date.now();
  const interval = now - createdAt < 2 * 60_000 ? 5_000 : 15_000;

  return Math.min(now + interval, createdAt + previewTimeout);
}

interface ObservedPull {
  url: string;
  state: RoomInfo["pullRequestState"];
}

export class AgentRoomCore {
  private observedPull?: ObservedPull;
  private repositoryConfiguration = false;
  private activeTurnInvocations = 0;
  protected pullRequestPublication?: Promise<PullRequestResult>;
  protected readonly workspace: RepositoryWorkspace;
  protected readonly sandbox: RailwayRoomSandbox;
  protected readonly runner?: RoomDependencies["runner"];
  protected readonly turns: TurnCoordinator;

  protected get roomID(): string {
    return this.ctx.id.name ?? this.getRoom().id;
  }

  constructor(
    protected readonly ctx: RoomContext,
    protected readonly env: RoomEnv,
    dependencies: RoomDependencies = {},
  ) {
    this.turns = new TurnCoordinator(ctx.storage.sql, () => {
      this.broadcast({ type: "room", room: this.getRoom() });
    });
    this.sandbox = new RailwayRoomSandbox(ctx.storage, env);
    this.workspace = new RepositoryWorkspace(ctx.storage, env, this.sandbox);

    if (dependencies.runner) {
      this.runner = dependencies.runner;
      migrateRoomSchema(ctx.storage.sql);
    } else if (env.OPENCODE_MODE === "live") {
      const hiddenRelayTables = hideRelayTablesForOpenCodeBootstrap(ctx.storage.sql);

      const host = ctx.blockConcurrencyWhile(async () => {
        try {
          if (!dependencies.createHost) {
            throw new Error("Live OpenCode host is not configured");
          }

          const opencode = await dependencies.createHost(this.sandbox, this.workspace);
          restoreRelayTables(ctx.storage.sql, hiddenRelayTables);
          migrateRoomSchema(ctx.storage.sql);

          return opencode;
        } catch (error) {
          restoreRelayTables(ctx.storage.sql, hiddenRelayTables);
          migrateRoomSchema(ctx.storage.sql);
          throw error;
        }
      });

      this.runner = new EmbeddedOpenCodeRunner(
        host.then(openCodeHost),
        this.workspace,
        this.sandbox,
      );
    } else {
      migrateRoomSchema(ctx.storage.sql);
    }
  }

  /** Opens an existing room; only the read-only demo room is created on first visit. */
  // eslint-disable-next-line require-await, typescript/require-await -- Preserve the async API: validation and storage failures must reject the returned promise.
  async initialize(roomID: string): Promise<boolean> {
    if (!this.roomExists()) {
      if ((this.ctx.id.name ?? roomID) !== DEMO_ROOM_ID) {
        return false;
      }

      this.ensureRoom(DEMO_ROOM_ID);
    }

    // The demo room never prepares a repository workspace or sandbox.
    if (!this.mode().demo) {
      this.prepareWorkspace();
    }

    return true;
  }

  // eslint-disable-next-line require-await, typescript/require-await -- Preserve the async API: validation and storage failures must reject the returned promise.
  async create(input: CreateRoomInput): Promise<void> {
    if (this.roomExists()) {
      throw new Error("Room already exists");
    }

    this.ensureRoom(this.ctx.id.name ?? input.roomID, input.creator);
    this.prepareWorkspace();
  }

  /** Origins of this room's verified previews, which may hand participants off and reconnect. */
  allowsOrigin(origin: string): boolean {
    return this.ctx.storage.sql
      .exec<PreviewURLRow>(
        "SELECT preview_url FROM relay_revisions WHERE status = 'ready' AND preview_url IS NOT NULL",
      )
      .toArray()
      .some((row) => URL.parse(row.preview_url)?.origin === origin);
  }

  private prepareWorkspace() {
    if (!this.sandbox.configured && this.getRoom().workspaceStatus !== "ready") {
      this.ctx.waitUntil(
        this.workspace
          .ensureReady()
          .then(() => this.broadcast({ type: "room", room: this.getRoom() }))
          .catch((error) => {
            // eslint-disable-next-line no-console -- Keep server diagnostics for the recoverable initialization failure.
            console.warn("Repository workspace initialization deferred", error);
            this.broadcast({ type: "room", room: this.getRoom() });
          }),
      );
    }
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequestResult> {
    if (this.mode().demo) {
      throw new Error(DEMO_READ_ONLY_NOTICE);
    }

    if (!input.sub || participantRole(input.sub, this.env) !== "maintainer") {
      throw new Error("Only room maintainers can publish its changes");
    }

    if (this.repositoryConfiguration) {
      throw new Error("Wait for repository configuration before publishing");
    }

    this.pullRequestPublication ??= this.publishPullRequest(input).finally(() => {
      this.pullRequestPublication = undefined;
    });

    const publication = await this.pullRequestPublication;

    return publication;
  }

  protected async publishPullRequest(input: CreatePullRequestInput): Promise<PullRequestResult> {
    const sealedCredential = await sealGitHubCredential(
      { accessToken: input.accessToken, login: input.login },
      this.env,
    );

    return this.publishWorkspace(input, sealedCredential);
  }

  private async publishWorkspace(
    input: CreatePullRequestInput,
    sealedCredential: string,
  ): Promise<PullRequestResult> {
    const workspace = await this.workspace.pullRequestWorkspace();

    // Publish exactly what the maintainer confirmed, never edits that arrived afterwards.
    if (workspace.workspaceRevision !== input.workspaceRevision) {
      throw new Error(
        "The workspace changed after you chose to publish. Review the latest changes and publish again.",
      );
    }

    const room = this.getRoom();
    const title = cleanPullRequestText(input.title, `Relay: ${room.title}`, 160);

    const body = cleanPullRequestText(
      input.body,
      [
        "Created from a collaborative Relay coding-agent session.",
        "",
        `Base commit: \`${workspace.commitSHA}\``,
        `Room: \`${room.id}\``,
        `Changed files: ${workspace.changes.map((change) => `\`${change.path}\``).join(", ")}`,
      ].join("\n"),
      20_000,
    );

    const existing: ExistingPullRequest | undefined =
      room.pullRequestURL &&
      room.pullRequestNumber &&
      room.pullRequestBranch &&
      room.pullRequestRepository &&
      room.pullRequestHeadSHA
        ? {
            number: room.pullRequestNumber,
            url: room.pullRequestURL,
            branch: room.pullRequestBranch,
            writeRepository: room.pullRequestRepository,
            headSHA: room.pullRequestHeadSHA,
          }
        : undefined;

    const result = await new GitHubPullRequestClient(input.accessToken).publish(
      {
        login: input.login,
        roomID: room.id,
        repository: workspace.repository,
        baseBranch: workspace.branch,
        baseCommitSHA: workspace.commitSHA,
        changes: workspace.changes,
        title,
        body,
      },
      existing,
    );

    this.ctx.storage.sql.exec(
      "UPDATE relay_room SET pull_request_url = ?, pull_request_number = ?, pull_request_branch = ?, pull_request_repository = ?, pull_request_head_sha = ?, github_credential = ?, published_workspace_revision = ? WHERE singleton = 1",
      result.url,
      result.number,
      result.branch,
      result.writeRepository,
      result.commitSHA,
      sealedCredential,
      workspace.workspaceRevision,
    );

    this.observedPull = { url: result.url, state: "open" };

    const revision = this.insertRevision({
      workspaceRevision: workspace.workspaceRevision,
      commitSHA: result.commitSHA,
      status: "waiting",
      provider: "github",
    });

    const event = this.insertEvent({
      id: crypto.randomUUID(),
      kind: "system",
      createdAt: Date.now(),
      payload: {
        type: "pull_request",
        text: pullRequestEventText(input.login, revision.sequence, result, existing),
        url: result.url,
        branch: result.branch,
        commitSHA: result.commitSHA,
        revision: revision.sequence,
      },
    });

    this.broadcast({ type: "room", room: this.getRoom() });
    this.broadcast({ type: "event", event });
    await this.ctx.storage.setAlarm(Date.now() + 2_000);

    return result;
  }

  // eslint-disable-next-line require-await, typescript/require-await -- Preserve the async API: validation and storage failures must reject the returned promise.
  async recordDeployment(input: RecordDeploymentInput): Promise<RoomRevision> {
    const revision = this.revisionForCommit(input.commitSHA);

    if (!revision) {
      throw new Error("Deployment does not match a published room revision");
    }

    // A poll started before the readiness callback can finish after it.
    if (revision.status === "ready" && input.status !== "ready") {
      return revision;
    }

    const previewURL = input.previewURL ? validatePreviewURL(input.previewURL) : undefined;

    if (input.status === "ready" && !previewURL) {
      throw new Error("A ready deployment requires a preview URL");
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE relay_revisions SET status = ?, preview_url = COALESCE(?, preview_url), provider = COALESCE(?, provider), deployment_id = COALESCE(?, deployment_id), failure = ?, updated_at = ? WHERE id = ?",
      input.status,
      previewURL ?? null,
      input.provider ?? null,
      input.deploymentID ?? null,
      input.failure ?? null,
      now,
      revision.id,
    );
    const updated = this.revisionByID(revision.id);

    if (!updated) {
      throw new Error("Saved room revision is missing");
    }

    if (input.status === "ready" || input.status === "failed") {
      releaseSettledGitHubCredential(this.ctx.storage.sql);

      const event = this.insertEvent({
        id: `deployment:${updated.id}:${input.status}`,
        kind: "system",
        createdAt: now,
        payload: {
          type: "deployment",
          status: input.status,
          text:
            input.status === "ready"
              ? `Revision ${updated.sequence} preview is ready`
              : `Revision ${updated.sequence} preview failed`,
          url: updated.previewURL,
          failure: updated.failure,
          revision: updated.sequence,
          commitSHA: updated.commitSHA,
        },
      });

      this.broadcast({ type: "event", event });
    }

    this.broadcast({ type: "room", room: this.getRoom() });

    return updated;
  }

  // eslint-disable-next-line require-await, typescript/require-await -- Preserve the async API: validation and storage failures must reject the returned promise.
  async createLocalPreview(input: CreateLocalPreviewInput): Promise<RoomRevision> {
    const room = this.getRoom();
    const workspaceRevision = room.workspaceRevision + 1;

    const commitSHA =
      input.commitSHA ??
      `local-${workspaceRevision}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

    this.ctx.storage.sql.exec(
      "UPDATE relay_room SET workspace_revision = ?, published_workspace_revision = ? WHERE singleton = 1",
      workspaceRevision,
      workspaceRevision,
    );

    const revision = this.insertRevision({
      workspaceRevision,
      commitSHA,
      status: "ready",
      previewURL: validatePreviewURL(input.previewURL),
      provider: "local",
    });

    const event = this.insertEvent({
      id: `deployment:${revision.id}:ready`,
      kind: "system",
      createdAt: revision.createdAt,
      payload: {
        type: "deployment",
        status: "ready",
        text: `Revision ${revision.sequence} preview is ready`,
        url: revision.previewURL,
        revision: revision.sequence,
        commitSHA: revision.commitSHA,
      },
    });

    this.broadcast({ type: "event", event });
    this.broadcast({ type: "room", room: this.getRoom() });

    return revision;
  }

  async createHandoff(input: CreateHandoffInput): Promise<HandoffTicket> {
    const revision = this.latestRevision();

    if (!revision?.previewURL || revision.status !== "ready") {
      throw new Error("The latest room preview is not ready");
    }

    const target = new URL(revision.previewURL);
    const currentOrigin = new URL(input.currentOrigin).origin;
    const controlOrigin = new URL(input.controlOrigin).origin;

    if (target.origin === currentOrigin) {
      throw new Error("The room is already on the latest preview");
    }

    const token = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
    const tokenHash = await sha256(token);
    const expiresAt = Date.now() + 60_000;
    this.ctx.storage.sql.exec(
      "INSERT INTO relay_handoffs (token_hash, revision_id, target_origin, participant_json, expires_at) VALUES (?, ?, ?, ?, ?)",
      tokenHash,
      revision.id,
      target.origin,
      JSON.stringify({
        sub: input.sub,
        participant: {
          ...input.participant,
          role: participantRole(input.sub, this.env),
        },
        clientState: validateHandoffClientState(input.clientState),
      }),
      expiresAt,
    );
    target.pathname = `/r/${encodeURIComponent(this.roomID)}`;
    target.searchParams.set("control", controlOrigin);
    target.hash = `handoff=${token}`;

    return { url: target.toString(), expiresAt };
  }

  async redeemHandoff(input: RedeemHandoffInput): Promise<RedeemedHandoff | null> {
    if (!/^[a-f0-9]{64}$/i.test(input.token)) {
      throw new Error("Invalid room handoff ticket");
    }

    const tokenHash = await sha256(input.token);

    const rows = this.ctx.storage.sql
      .exec<HandoffRow>("SELECT * FROM relay_handoffs WHERE token_hash = ?", tokenHash)
      .toArray();

    const handoff = rows[0];

    if (!handoff || handoff.used_at || handoff.expires_at <= Date.now()) {
      throw new Error("Room handoff ticket is expired or already used");
    }

    if (new URL(input.targetOrigin).origin !== handoff.target_origin) {
      throw new Error("Room handoff ticket was issued for another preview");
    }

    const stored = z
      .object({
        sub: z.string().optional(),
        participant: handoffParticipantSchema,
        clientState: handoffClientStateSchema.optional(),
      })
      .parse(JSON.parse(handoff.participant_json));

    if (stored.sub !== input.sub) {
      return null;
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE relay_handoffs SET used_at = ? WHERE token_hash = ? AND used_at IS NULL",
      now,
      tokenHash,
    );
    this.ctx.storage.sql.exec(
      "UPDATE relay_revisions SET activated_at = COALESCE(activated_at, ?) WHERE id = (SELECT revision_id FROM relay_handoffs WHERE token_hash = ?)",
      now,
      tokenHash,
    );
    this.broadcast({ type: "room", room: this.getRoom() });

    return {
      participant: { ...stored.participant, role: participantRole(input.sub, this.env) },
      clientState: stored.clientState,
      roomID: this.roomID,
    };
  }

  // eslint-disable-next-line require-await, typescript/require-await -- Preserve the async API: validation and storage failures must reject the returned promise.
  async activateRevision(input: ActivateRevisionInput): Promise<RoomRevision> {
    const revision = this.revisionByID(input.revisionID);

    if (!revision?.previewURL || revision.status !== "ready") {
      throw new Error("Room revision is not ready");
    }

    if (new URL(revision.previewURL).origin !== new URL(input.currentOrigin).origin) {
      throw new Error("Room revision belongs to another preview origin");
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE relay_revisions SET activated_at = COALESCE(activated_at, ?) WHERE id = ?",
      now,
      revision.id,
    );
    const updated = this.revisionByID(revision.id);

    if (!updated) {
      throw new Error("Saved room revision is missing");
    }

    this.broadcast({ type: "room", room: this.getRoom() });

    return updated;
  }

  async alarm(): Promise<void> {
    const room = this.getRoomOrNull();

    if (!room?.pullRequestHeadSHA) {
      return;
    }

    const revision = pendingPreview(room);

    if (!revision) {
      return;
    }

    // Recover previews whose successful callback was overwritten by an older poll.
    if (revision.previewURL) {
      const ready = await verifyPreview(revision.previewURL, revision.commitSHA).then(
        () => true,
        () => false,
      );

      if (pendingPreview(this.getRoomOrNull())?.id !== revision.id) {
        return;
      }

      if (ready) {
        await this.recordDeployment({
          commitSHA: revision.commitSHA,
          status: "ready",
          previewURL: revision.previewURL,
          provider: revision.provider,
          deploymentID: revision.deploymentID,
        });

        return;
      }
    }

    if (Date.now() - revision.createdAt >= previewTimeout) {
      await this.recordDeployment({
        commitSHA: revision.commitSHA,
        status: "failed",
        provider: revision.provider,
        failure: "Preview deployment was not ready within 15 minutes",
      });

      return;
    }

    const lookup = cloudflarePreviewLookup(this.env);

    if (
      lookup &&
      room.pullRequestRepository?.toLowerCase() === DEFAULT_REPOSITORY &&
      room.pullRequestBranch?.startsWith("relay/")
    ) {
      const deployment = await lookup(room.pullRequestBranch, revision.commitSHA).catch(() => null);

      if (pendingPreview(this.getRoomOrNull())?.id !== revision.id) {
        return;
      }

      if (deployment) {
        await this.recordDeployment({
          ...deployment,
          commitSHA: revision.commitSHA,
          status: "ready",
          provider: "cloudflare-workers-builds",
        });
      } else {
        await this.ctx.storage.setAlarm(nextPreviewAlarm(revision.createdAt));
      }

      return;
    }

    const credential = this.githubCredential();

    if (!credential) {
      return;
    }

    const session = await unsealGitHubCredential(credential, this.env);

    const observation = await new GitHubPullRequestClient(session.accessToken).findDeployment(
      room.repository,
      room.pullRequestHeadSHA,
    );

    if (observation.status === "ready" && observation.environmentURL) {
      await verifyPreview(observation.environmentURL, room.pullRequestHeadSHA);
    }

    if (pendingPreview(this.getRoomOrNull())?.id !== revision.id) {
      return;
    }

    await this.recordDeployment({
      commitSHA: room.pullRequestHeadSHA,
      status: observation.status,
      previewURL: observation.environmentURL,
      provider: "github",
      deploymentID: observation.deploymentID,
      failure: observation.failure,
    });

    if (observation.status === "waiting" || observation.status === "building") {
      await this.ctx.storage.setAlarm(nextPreviewAlarm(revision.createdAt));
    }
  }

  private async refreshPullRequest() {
    const room = this.getRoom();

    if (!room.pullRequestNumber || !room.pullRequestURL) {
      return;
    }

    const observation = { url: room.pullRequestURL, state: room.pullRequestState };
    this.observedPull = observation;

    const state = await publicPullRequestState(room.repository, room.pullRequestNumber).catch(
      () => null,
    );

    // A newer connection or publication supersedes this observation.
    if (this.observedPull !== observation || (state ?? undefined) === observation.state) {
      return;
    }

    observation.state = state ?? undefined;
    this.broadcast({ type: "room", room: this.getRoom() });
  }

  // eslint-disable-next-line require-await, typescript/require-await -- Preserve the async API: validation and storage failures must reject the returned promise.
  async fetch(request: Request): Promise<Response> {
    const admission = this.admit(request);

    if (admission.ok) {
      this.ctx.waitUntil(this.refreshPullRequest());
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return admission.ok
        ? Response.json(this.snapshot(admission.viewer))
        : Response.json({ error: admission.error }, { status: admission.status });
    }

    if (!admission.ok) {
      return rejectedSocket(admission.closeCode, admission.error);
    }

    const { participant } = admission.viewer;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      participant,
      admitted: "sidequest",
      sessionId: requestViewer(request)?.sessionId,
    } satisfies SocketAttachment);
    this.upsertParticipant(participant);
    server.send(JSON.stringify(this.snapshot(admission.viewer)));
    this.broadcastPresence();

    return new Response(null, { status: 101, webSocket: client });
  }

  /** Decides who a connection is and what it may do, from the session subject the Worker verified. */
  protected admit(request: Request): RoomAdmission {
    if (!this.roomExists()) {
      return { ok: false, status: 404, closeCode: 4404, error: "Room not found" };
    }

    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    // Session cookies reach other same-site pages too, so only Relay and this room's previews join.
    if (origin && !sameHost(origin, url) && !this.allowsOrigin(origin)) {
      return { ok: false, status: 403, closeCode: 4403, error: "This page cannot join the room" };
    }

    const mode = this.mode();
    const viewer = requestViewer(request);

    if (mode.restricted && !mode.demo && !viewer) {
      return {
        ok: false,
        status: 401,
        closeCode: 4401,
        error: "Sign in with Sidequest to join this live room",
      };
    }

    const identity = viewerIdentity(
      viewer,
      url.searchParams.get("participant"),
      url.searchParams.get("name"),
    );

    const role = participantRole(viewer?.sub, this.env);

    const participant = {
      ...identity,
      role,
      color: PARTICIPANT_COLORS[Math.abs(hashCode(identity.id)) % PARTICIPANT_COLORS.length],
    };

    return { ok: true, viewer: { participant, ...roomCapabilities(role, mode) } };
  }

  async webSocketMessage(socket: RoomSocket, raw: string | ArrayBuffer): Promise<void> {
    const attachment = admittedSocket(socket);

    // Sockets opened before server-assigned roles carry a client-chosen role: make them rejoin.
    if (!attachment) {
      socket.close(4000, "Rejoin the room");

      return;
    }

    let requestID: string | undefined;

    try {
      if (attachment.sessionId && !(await this.activeSession(attachment))) {
        socket.close(4000, "Rejoin the room");

        return;
      }

      const text = raw instanceof ArrayBuffer ? new TextDecoder().decode(raw) : raw;
      const received: unknown = JSON.parse(text);
      ({ requestID } = requestEnvelopeSchema.parse(received));
      const message = parseClientMessage(received);
      await this.handleClientMessage(socket, attachment.participant, message);
    } catch (error) {
      this.send(socket, {
        type: "error",
        message: error instanceof Error ? error.message : "Invalid message",
        requestID,
      });
    }
  }

  // eslint-disable-next-line require-await, typescript/require-await -- Preserve the async API: validation and storage failures must reject the returned promise.
  async webSocketClose(socket: RoomSocket): Promise<void> {
    const attachment = admittedSocket(socket);

    if (attachment) {
      this.ctx.storage.sql.exec(
        "UPDATE relay_participants SET last_seen = ? WHERE id = ?",
        Date.now(),
        attachment.participant.id,
      );
    }

    this.broadcastPresence();
  }

  async webSocketError(socket: RoomSocket): Promise<void> {
    await this.webSocketClose(socket);
  }

  protected ensureRoom(roomID: string, createdBy?: string) {
    if (this.roomExists()) {
      return;
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO relay_room (singleton, room_id, title, repository, branch, agent_status, workspace_status, created_by) VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
      roomID,
      "Investigate reconnect loop",
      DEFAULT_REPOSITORY,
      DEFAULT_BRANCH,
      "idle",
      "cloning",
      createdBy ?? null,
    );
  }

  protected roomExists(): boolean {
    return (
      this.ctx.storage.sql.exec<SqlCountRow>("SELECT COUNT(*) AS count FROM relay_room").one()
        .count > 0
    );
  }

  protected mode(): RoomMode {
    return roomMode(this.env, this.roomID);
  }

  private requirePrompt(participant: SocketAttachment["participant"]) {
    if (!roomCapabilities(participant.role, this.mode()).canPrompt) {
      throw new Error(LIVE_PROMPT_DENIED);
    }
  }

  protected async handleClientMessage(
    socket: RoomSocket,
    participant: SocketAttachment["participant"],
    message: ClientMessage,
  ) {
    if (message.type === "ping") {
      this.send(socket, { type: "ack" });

      return;
    }

    if (this.mode().demo) {
      throw new Error(DEMO_READ_ONLY_NOTICE);
    }

    if (message.type === "permission.reply") {
      if (participant.role !== "maintainer") {
        throw new Error("Only maintainers can resolve side effects");
      }

      await this.replyToPermission(message.requestID, message.reply, participant);
      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    if (message.type === "question.reply" || message.type === "question.cancel") {
      this.requirePrompt(participant);
      const sessionID = this.getRoom().opencodeSessionID;

      if (!this.runner || !sessionID || message.sessionID !== sessionID) {
        throw new Error("This question is no longer active");
      }

      if (message.type === "question.reply") {
        await this.runner.replyToForm(message.sessionID, message.formID, message.answer);
      } else {
        await this.runner.cancelForm(message.sessionID, message.formID);
      }

      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    if (message.type === "room.configure") {
      if (participant.role !== "maintainer") {
        throw new Error("Only maintainers can change the repository");
      }

      if (
        this.repositoryConfiguration ||
        this.activeTurnInvocations > 0 ||
        this.pullRequestPublication ||
        this.workspace.isPreparing
      ) {
        throw new Error("Wait for active workspace operations before changing the repository");
      }

      this.repositoryConfiguration = true;
      let info;

      try {
        info = await this.workspace.configure(message.repository, message.branch);
      } finally {
        this.repositoryConfiguration = false;
      }

      const event = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "system",
        createdAt: Date.now(),
        actor: participant,
        payload: {
          type: "repository",
          text: `Workspace changed to ${info.repository}@${info.branch}`,
          commitSHA: info.commitSHA,
        },
      });

      this.broadcast({ type: "room", room: this.getRoom() });
      this.broadcast({ type: "event", event });
      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    if (message.type === "room.rename") {
      if (participant.role !== "maintainer") {
        throw new Error("Only maintainers can rename the room");
      }

      this.ctx.storage.sql.exec(
        "UPDATE relay_room SET title = ?, title_auto = 0 WHERE singleton = 1",
        message.title,
      );
      this.broadcast({ type: "room", room: this.getRoom() });
      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    if (message.type === "room.model.configure") {
      if (participant.role !== "maintainer") {
        throw new Error("Only maintainers can change the model");
      }

      const room = this.getRoom();

      if (room.agentStatus === "running") {
        throw new Error("Pause the agent before changing the model");
      }

      const models = await this.availableOpenCodeModels();
      const selected = models.find((model) => model.id === message.model);

      if (!selected) {
        throw new Error("That model is not available from OpenCode");
      }

      this.ctx.storage.sql.exec(
        "UPDATE relay_room SET opencode_model = ? WHERE singleton = 1",
        selected.id,
      );

      const event = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "system",
        createdAt: Date.now(),
        actor: participant,
        payload: {
          type: "model",
          text: `OpenCode model changed to ${selected.name}`,
          model: selected.id,
        },
      });

      this.broadcast({ type: "room", room: this.getRoom() });
      this.broadcast({ type: "event", event });
      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    if (message.type === "agent.pause") {
      this.requirePrompt(participant);
      const room = this.getRoom();
      this.turns.pause();

      if (room.opencodeSessionID) {
        await this.runner?.interrupt(room.opencodeSessionID).catch(() => {});
      }

      return;
    }

    if (message.type === "brief.update") {
      if (participant.role !== "maintainer") {
        throw new Error("Only maintainers can edit the implementation brief");
      }

      const previousStatus = this.getBrief().review.status;
      const now = Date.now();
      this.ctx.storage.sql.exec(
        "UPDATE relay_brief SET objective = ?, constraints_json = ?, validation_json = ?, updated_at = ?, updated_by_json = ?, revision = revision + 1, review_status = 'draft', review_started_at = NULL, review_started_by_json = NULL, review_resolved_at = NULL, review_resolved_by_json = NULL WHERE singleton = 1",
        message.objective,
        JSON.stringify(message.constraints),
        JSON.stringify(message.validation),
        now,
        JSON.stringify(participant),
      );

      const event = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "system",
        createdAt: now,
        actor: participant,
        payload: {
          type: "brief_review",
          action: "updated",
          text:
            previousStatus === "draft"
              ? `${participant.name} updated the implementation brief`
              : `${participant.name} updated the implementation brief and returned it to draft`,
        },
      });

      this.broadcastPlanning();
      this.broadcast({ type: "event", event });
      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    if (message.type === "decision.create") {
      if (participant.role !== "maintainer") {
        throw new Error("Only maintainers can record decisions");
      }

      if (message.sourceEventID && !this.hasEvent(message.sourceEventID)) {
        throw new Error("The linked timeline event no longer exists");
      }

      const decisionID = crypto.randomUUID();
      const now = Date.now();
      this.ctx.storage.sql.exec(
        "INSERT INTO relay_decisions (id, text, rationale, source_event_id, actor_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        decisionID,
        message.text,
        message.rationale ?? null,
        message.sourceEventID ?? null,
        JSON.stringify(participant),
        now,
      );

      const event = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "system",
        createdAt: now,
        actor: participant,
        payload: {
          type: "decision",
          decisionID,
          text: `${participant.name} recorded a decision: ${message.text}`,
        },
      });

      this.broadcastPlanning();
      this.broadcast({ type: "event", event });
      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    if (message.type === "brief.review.start") {
      const brief = this.getBrief();

      if (!brief.objective) {
        throw new Error("Add an objective before starting review");
      }

      if (brief.review.status === "in_review") {
        throw new Error("The implementation brief is already in review");
      }

      if (brief.review.status !== "draft") {
        throw new Error("Edit the implementation brief before starting another review");
      }

      const now = Date.now();
      this.ctx.storage.sql.exec(
        "UPDATE relay_brief SET review_status = 'in_review', review_round = review_round + 1, review_started_at = ?, review_started_by_json = ?, review_resolved_at = NULL, review_resolved_by_json = NULL WHERE singleton = 1",
        now,
        JSON.stringify(participant),
      );

      const event = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "system",
        createdAt: now,
        actor: participant,
        payload: {
          type: "brief_review",
          action: "started",
          text: `${participant.name} requested review of the implementation brief`,
        },
      });

      this.broadcastPlanning();
      this.broadcast({ type: "event", event });
      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    if (message.type === "brief.review.comment") {
      const brief = this.getBrief();

      if (brief.review.status !== "in_review") {
        throw new Error("Start a review before leaving feedback");
      }

      const now = Date.now();
      this.insertBriefReviewComment(brief.review.round, message.text, participant, now);

      const event = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "system",
        createdAt: now,
        actor: participant,
        payload: {
          type: "brief_review",
          action: "commented",
          text: `${participant.name} left feedback on the implementation brief`,
        },
      });

      this.broadcastPlanning();
      this.broadcast({ type: "event", event });
      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    if (message.type === "brief.review.resolve") {
      const brief = this.getBrief();

      if (brief.review.status !== "in_review") {
        throw new Error("The implementation brief is not in review");
      }

      const now = Date.now();

      if (message.comment) {
        this.insertBriefReviewComment(brief.review.round, message.comment, participant, now);
      }

      this.ctx.storage.sql.exec(
        "UPDATE relay_brief SET review_status = ?, review_resolved_at = ?, review_resolved_by_json = ? WHERE singleton = 1",
        message.outcome,
        now,
        JSON.stringify(participant),
      );
      const approved = message.outcome === "approved";

      const event = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "system",
        createdAt: now,
        actor: participant,
        payload: {
          type: "brief_review",
          action: message.outcome,
          text: approved
            ? `${participant.name} approved the implementation brief`
            : `${participant.name} requested changes to the implementation brief`,
        },
      });

      this.broadcastPlanning();
      this.broadcast({ type: "event", event });
      this.send(socket, { type: "ack", requestID: message.requestID });

      return;
    }

    this.requirePrompt(participant);

    if (this.repositoryConfiguration) {
      throw new Error("Wait for repository configuration before sending a prompt");
    }

    const promptPayload: JsonRecord = { text: message.text, delivery: message.delivery };

    if (message.delivery === "queue") {
      promptPayload.queueStatus = "pending";
    }

    const event = this.insertEvent({
      id: crypto.randomUUID(),
      kind: "prompt",
      createdAt: Date.now(),
      actor: participant,
      payload: promptPayload,
    });

    this.broadcast({ type: "event", event });
    this.send(socket, { type: "ack", requestID: message.requestID });

    const configurationError = liveOpenCodeConfigurationError(this.env);

    if (configurationError) {
      this.setRoomStatus("error");

      const unavailable = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "opencode",
        createdAt: Date.now(),
        payload: {
          type: "text",
          text: `Agent unavailable: ${configurationError}`,
        },
      });

      this.broadcast({ type: "event", event: unavailable });

      return;
    }

    if (!hasLiveOpenCode(this.env)) {
      if (message.delivery === "queue" && this.getRoom().agentStatus === "running") {
        return;
      }

      const turn = this.turns.start();
      this.activeTurnInvocations += 1;

      try {
        if (message.delivery === "queue") {
          this.consumeQueuedPrompt(event.id);
        }

        const emitEvent = (payload: JsonRecord) => {
          if (!turn.isRunning()) {
            return;
          }

          const simulated = this.insertEvent({
            id: crypto.randomUUID(),
            kind: "opencode",
            createdAt: Date.now(),
            payload,
          });

          this.broadcast({ type: "event", event: simulated });
        };

        await runSimulatedTurn({
          prompt: message.text,
          workspace: this.workspace,
          emitEvent,
        });
        await drainSimulatedQueue({
          nextQueuedPrompt: () => (turn.isRunning() ? this.getQueue()[0] : undefined),
          consumeQueuedPrompt: (eventID) => {
            this.consumeQueuedPrompt(eventID);
          },
          runTurn: (text) =>
            runSimulatedTurn({
              prompt: text,
              workspace: this.workspace,
              emitEvent,
            }),
        });
        turn.complete("idle");
      } catch (error) {
        if (!turn.isCurrent()) {
          return;
        }

        turn.complete("error");
        throw error;
      } finally {
        this.activeTurnInvocations -= 1;
      }

      return;
    }

    const turn = this.turns.start();
    this.activeTurnInvocations += 1;

    try {
      const result = await this.runNativeOpenCodeTurn(
        message.text,
        message.delivery,
        message.delivery === "queue" ? event.id : undefined,
        turn,
      );

      turn.complete(
        result === "succeeded" ? "idle" : result === "interrupted" ? "paused" : "error",
      );
    } catch (error) {
      if (!turn.isCurrent() || error instanceof InactiveAgentTurnError) {
        return;
      }

      turn.complete("error");

      const failed = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "system",
        createdAt: Date.now(),
        payload: {
          type: "runner_error",
          text: `Agent turn failed: ${error instanceof Error ? error.message : "Unknown runner error"}`,
        },
      });

      this.broadcast({ type: "event", event: failed });
      throw error;
    } finally {
      this.activeTurnInvocations -= 1;
    }
  }

  protected async runNativeOpenCodeTurn(
    prompt: string,
    delivery: "steer" | "queue",
    queuedPromptID: string | undefined,
    turn: AgentTurn,
  ): Promise<"succeeded" | "failed" | "interrupted"> {
    const room = this.getRoom();
    const workspace = await this.workspace.nativeAgentWorkspace();

    if (!turn.isRunning()) {
      return "interrupted";
    }

    if (!this.runner) {
      throw new Error("Embedded OpenCode is not running");
    }

    let queueConsumed = false;
    let checkpointedChanges: WorkspaceChange[] | undefined;
    let result: EmbeddedTurnResult;

    try {
      result = await this.runner.turn(
        {
          roomID: room.id,
          prompt,
          delivery,
          model: room.model,
          sessionID: room.opencodeSessionID,
          after: this.openCodeCursor(),
          isCurrent: turn.isCurrent,
          isRunning: turn.isRunning,
        },
        (event) => {
          // Admission belongs to this prompt even if a newer turn now owns the room.
          if (event.type === "accepted" && !queueConsumed && queuedPromptID) {
            queueConsumed = true;
            this.consumeQueuedPrompt(queuedPromptID);
          }

          if (!turn.isCurrent()) {
            return;
          }

          if (event.type === "changes") {
            checkpointedChanges = event.changes;
          }

          if (!turn.isRunning()) {
            return;
          }

          this.handleNativeRunnerEvent(event);
        },
      );
    } catch (error) {
      if (
        turn.isCurrent() &&
        checkpointedChanges &&
        JSON.stringify(workspace.changes) !== JSON.stringify(checkpointedChanges)
      ) {
        this.workspace.syncNativeAgentChanges(checkpointedChanges);
        this.ctx.storage.sql.exec(
          "UPDATE relay_room SET workspace_revision = workspace_revision + 1 WHERE singleton = 1",
        );
      }

      throw error;
    }

    if (!turn.isCurrent()) {
      return result.status;
    }

    this.ctx.storage.sql.exec(
      "UPDATE relay_room SET opencode_session_id = ?, opencode_event_cursor = ? WHERE singleton = 1",
      result.sessionID,
      result.cursor ?? null,
    );
    this.workspace.syncNativeAgentChanges(result.changes);
    const workspaceChanged = JSON.stringify(workspace.changes) !== JSON.stringify(result.changes);

    if (workspaceChanged) {
      this.ctx.storage.sql.exec(
        "UPDATE relay_room SET workspace_revision = workspace_revision + 1 WHERE singleton = 1",
      );
    }

    return result.status;
  }

  protected handleNativeRunnerEvent(event: NativeRunnerEvent) {
    if (event.type === "status") {
      const status = this.insertEvent({
        id: crypto.randomUUID(),
        kind: "system",
        createdAt: Date.now(),
        payload: { type: "runner_status", text: event.message },
      });

      this.broadcast({ type: "event", event: status });

      return;
    }

    if (event.type === "session") {
      this.ctx.storage.sql.exec(
        "UPDATE relay_room SET opencode_event_cursor = CASE WHEN opencode_session_id = ? THEN opencode_event_cursor END, opencode_session_id = ? WHERE singleton = 1",
        event.sessionID,
        event.sessionID,
      );

      return;
    }

    if (event.type !== "opencode") {
      return;
    }

    const eventRecord = normalizeNativeEvent(unwrapNativeEvent(event.event));

    const eventIdentity = z
      .object({
        id: z.string().optional().catch(undefined),
        created: z.number().optional().catch(undefined),
      })
      .parse(eventRecord);

    const data = asRecord(eventRecord.data);
    this.captureOpenCodePermission(eventRecord, data);
    this.captureSessionTitle(eventRecord);

    const part = recordStreamPart(this.ctx.storage.sql, eventRecord);

    const frame: Omit<TimelineEvent, "seq"> = {
      id:
        eventIdentity.id ??
        (event.cursor ? `opencode:${this.roomID}:${event.cursor}` : crypto.randomUUID()),
      kind: "opencode",
      createdAt: eventIdentity.created ?? Date.now(),
      payload: { type: "raw", event: eventRecord },
    };

    const seq = part?.seq ?? this.insertEvent({ ...frame, id: part?.id ?? frame.id }).seq;

    if (event.cursor) {
      this.ctx.storage.sql.exec(
        "UPDATE relay_room SET opencode_event_cursor = ? WHERE singleton = 1",
        event.cursor,
      );
    }

    this.broadcast({ type: "event", event: { ...frame, seq } }, part?.delta);
  }

  protected openCodeCursor(): string | undefined {
    return (
      this.ctx.storage.sql
        .exec<OpenCodeCursorRow>("SELECT opencode_event_cursor FROM relay_room WHERE singleton = 1")
        .one().opencode_event_cursor ?? undefined
    );
  }

  protected captureSessionTitle(eventRecord: JsonRecord) {
    const title = sessionTitleFromEvent(eventRecord);

    if (!title) {
      return;
    }

    const room = this.getRoomOrNull();

    if (!room?.titleAuto) {
      return;
    }

    if (room.title === title) {
      return;
    }

    this.setRoomTitle(title);

    const event = this.insertEvent({
      id: crypto.randomUUID(),
      kind: "system",
      createdAt: Date.now(),
      payload: {
        type: "session_title",
        text: `OpenCode titled the session “${title}”`,
        title,
      },
    });

    this.broadcast({ type: "event", event });
  }

  protected captureOpenCodePermission(event: JsonRecord, data: JsonRecord) {
    const permission = z
      .object({
        id: z.string().optional().catch(undefined),
        requestID: z.string().optional().catch(undefined),
        message: z.string().nullable().catch(null),
      })
      .parse(data);

    if (event.type === "permission.asked" && permission.id !== undefined) {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO relay_permissions (id, session_id, action, resources_json, message, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        permission.id,
        textValue(data.sessionID ?? ""),
        textValue(data.action ?? "Side effect"),
        JSON.stringify(Array.isArray(data.resources) ? data.resources : []),
        permission.message,
        "pending",
        Date.now(),
      );
      this.broadcast({
        type: "permissions",
        permissions: this.getPermissions(),
      });
    }

    if (event.type === "permission.replied" && permission.requestID !== undefined) {
      this.ctx.storage.sql.exec(
        "UPDATE relay_permissions SET status = ? WHERE id = ?",
        data.reply === "reject" ? "denied" : "approved",
        permission.requestID,
      );
      this.broadcast({
        type: "permissions",
        permissions: this.getPermissions(),
      });
    }
  }

  // eslint-disable-next-line require-await, typescript/require-await -- Preserve the async API: validation and storage failures must reject the returned promise.
  protected async replyToPermission(
    requestID: string,
    reply: "once" | "reject",
    participant: SocketAttachment["participant"],
  ) {
    const permission = this.ctx.storage.sql
      .exec<PermissionRow>("SELECT * FROM relay_permissions WHERE id = ?", requestID)
      .toArray()[0];

    if (permission?.status !== "pending") {
      throw new Error("Permission request is no longer pending");
    }

    const status = reply === "reject" ? "denied" : "approved";
    this.ctx.storage.sql.exec(
      "UPDATE relay_permissions SET status = ? WHERE id = ?",
      status,
      requestID,
    );

    const event = this.insertEvent({
      id: crypto.randomUUID(),
      kind: "permission",
      createdAt: Date.now(),
      actor: participant,
      payload: { requestID, action: permission.action, status, reply },
    });

    this.broadcast({ type: "event", event });
    this.broadcast({ type: "permissions", permissions: this.getPermissions() });
  }

  protected insertEvent(event: Omit<TimelineEvent, "seq">, ignoreDuplicate = true): TimelineEvent {
    const insert = ignoreDuplicate ? "INSERT OR IGNORE" : "INSERT";

    const queueStatus =
      event.kind === "prompt" && event.payload.delivery === "queue" ? "pending" : null;

    this.ctx.storage.sql.exec(
      `${insert} INTO relay_events (id, kind, created_at, actor_json, payload_json, queue_status) VALUES (?, ?, ?, ?, ?, ?)`,
      event.id,
      event.kind,
      event.createdAt,
      event.actor ? JSON.stringify(event.actor) : null,
      JSON.stringify(event.payload),
      queueStatus,
    );

    const row = this.ctx.storage.sql
      .exec<EventRow>("SELECT * FROM relay_events WHERE id = ?", event.id)
      .one();

    return this.rowToEvent(row);
  }

  protected getEvents(): TimelineEvent[] {
    return this.ctx.storage.sql
      .exec<EventRow>(
        "SELECT * FROM (SELECT * FROM relay_events ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC",
        SNAPSHOT_EVENT_LIMIT,
      )
      .toArray()
      .map((row) => this.rowToEvent(row));
  }

  protected rowToEvent(row: EventRow): TimelineEvent {
    const payload = jsonRecordSchema.parse(JSON.parse(row.payload_json));

    if (row.kind === "prompt" && payload.delivery === "queue") {
      payload.queueStatus = row.queue_status ?? "consumed";
    }

    return {
      seq: row.seq,
      id: row.id,
      kind: row.kind,
      createdAt: row.created_at,
      actor: row.actor_json ? actorSchema.parse(JSON.parse(row.actor_json)) : undefined,
      payload,
    };
  }

  protected upsertParticipant(
    participant: Pick<Participant, "id" | "name" | "role" | "color">,
    lastSeen = Date.now(),
  ) {
    this.ctx.storage.sql.exec(
      "INSERT INTO relay_participants (id, name, role, color, last_seen) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = excluded.role, color = excluded.color, last_seen = excluded.last_seen",
      participant.id,
      participant.name,
      participant.role,
      participant.color,
      lastSeen,
    );
  }

  protected getParticipants(): Participant[] {
    const onlineIDs = new Set(
      this.ctx.getWebSockets().flatMap((socket) => {
        const attachment = admittedSocket(socket);

        return attachment ? [attachment.participant.id] : [];
      }),
    );

    return this.ctx.storage.sql
      .exec<ParticipantRow>("SELECT * FROM relay_participants ORDER BY last_seen DESC")
      .toArray()
      .map((row) => ({
        id: row.id,
        name: row.name,
        role: row.id.startsWith("sidequest:")
          ? participantRole(row.id.slice("sidequest:".length), this.env)
          : row.id.startsWith("guest:")
            ? participantRole(undefined, this.env)
            : "contributor",
        color: row.color,
        lastSeen: row.last_seen,
        online: onlineIDs.has(row.id),
      }));
  }

  protected getPermissions(): PermissionRequest[] {
    return this.ctx.storage.sql
      .exec<PermissionRow>("SELECT * FROM relay_permissions ORDER BY created_at DESC")
      .toArray()
      .map((row) => ({
        id: row.id,
        sessionID: row.session_id,
        action: row.action,
        resources: z.array(z.string()).parse(JSON.parse(row.resources_json)),
        message: row.message ?? undefined,
        status: row.status,
        createdAt: row.created_at,
      }));
  }

  protected getQueue(): QueuedPrompt[] {
    const events = this.ctx.storage.sql
      .exec<EventRow>(
        "SELECT * FROM relay_events WHERE kind = 'prompt' AND queue_status = 'pending' ORDER BY seq ASC",
      )
      .toArray()
      .map((row) => this.rowToEvent(row));

    return queuedPrompts(events);
  }

  protected consumeQueuedPrompt(eventID: string) {
    this.ctx.storage.sql.exec(
      "UPDATE relay_events SET queue_status = 'consumed' WHERE id = ? AND queue_status = 'pending'",
      eventID,
    );

    const rows = this.ctx.storage.sql
      .exec<EventRow>("SELECT * FROM relay_events WHERE id = ?", eventID)
      .toArray();

    if (rows.length) {
      this.broadcast({ type: "event", event: this.rowToEvent(rows[0]) });
    }
  }

  protected insertRevision(input: InsertRevisionInput): RoomRevision {
    const now = Date.now();

    const sequence = this.ctx.storage.sql
      .exec<RevisionSequenceRow>(
        "SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM relay_revisions",
      )
      .one().sequence;

    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      "INSERT INTO relay_revisions (id, sequence, workspace_revision, commit_sha, status, preview_url, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      sequence,
      input.workspaceRevision,
      input.commitSHA,
      input.status,
      input.previewURL ?? null,
      input.provider ?? null,
      now,
      now,
    );
    const revision = this.revisionByID(id);

    if (!revision) {
      throw new Error("Saved room revision is missing");
    }

    return revision;
  }

  protected revisionByID(id: string): RoomRevision | undefined {
    const row = this.ctx.storage.sql
      .exec<RevisionRow>("SELECT * FROM relay_revisions WHERE id = ?", id)
      .toArray()[0];

    return row ? this.rowToRevision(row) : undefined;
  }

  protected revisionForCommit(commitSHA: string): RoomRevision | undefined {
    const row = this.ctx.storage.sql
      .exec<RevisionRow>("SELECT * FROM relay_revisions WHERE commit_sha = ?", commitSHA)
      .toArray()[0];

    return row ? this.rowToRevision(row) : undefined;
  }

  protected latestRevision(): RoomRevision | undefined {
    const row = this.ctx.storage.sql
      .exec<RevisionRow>("SELECT * FROM relay_revisions ORDER BY sequence DESC LIMIT 1")
      .toArray()[0];

    return row ? this.rowToRevision(row) : undefined;
  }

  protected activeRevision(): RoomRevision | undefined {
    const row = this.ctx.storage.sql
      .exec<RevisionRow>(
        "SELECT * FROM relay_revisions WHERE activated_at IS NOT NULL ORDER BY activated_at DESC LIMIT 1",
      )
      .toArray()[0];

    return row ? this.rowToRevision(row) : undefined;
  }

  protected rowToRevision(row: RevisionRow): RoomRevision {
    return {
      id: row.id,
      sequence: row.sequence,
      workspaceRevision: row.workspace_revision,
      commitSHA: row.commit_sha,
      status: row.status,
      previewURL: row.preview_url ?? undefined,
      provider: row.provider ?? undefined,
      deploymentID: row.deployment_id ?? undefined,
      failure: row.failure ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      activatedAt: row.activated_at ?? undefined,
    };
  }

  protected githubCredential(): string | undefined {
    return (
      this.ctx.storage.sql
        .exec<GitHubCredentialRow>("SELECT github_credential FROM relay_room WHERE singleton = 1")
        .one().github_credential ?? undefined
    );
  }

  protected getRoomOrNull(): RoomInfo | null {
    const rows = this.ctx.storage.sql
      .exec<RoomRow>("SELECT * FROM relay_room WHERE singleton = 1")
      .toArray();

    if (!rows.length) {
      return null;
    }

    const row = rows[0];

    return {
      id: row.room_id,
      title: row.title,
      repository: row.repository,
      branch: row.branch,
      commitSHA: row.commit_sha ?? undefined,
      workspaceStatus: row.workspace_status,
      workspaceDeferred:
        row.workspace_status === "cloning" &&
        this.sandbox.configured &&
        !this.workspace.isPreparing,
      workspaceError: row.workspace_error ?? undefined,
      agentStatus: row.agent_status,
      model: roomOpenCodeModel(this.env, row.opencode_model),
      opencodeSessionID: row.opencode_session_id ?? undefined,
      workspaceRevision: row.workspace_revision,
      publishedWorkspaceRevision: row.published_workspace_revision,
      pullRequestState:
        this.observedPull?.url === row.pull_request_url ? this.observedPull?.state : undefined,
      pullRequestURL: row.pull_request_url ?? undefined,
      pullRequestNumber: row.pull_request_number ?? undefined,
      pullRequestBranch: row.pull_request_branch ?? undefined,
      pullRequestRepository: row.pull_request_repository ?? undefined,
      pullRequestHeadSHA: row.pull_request_head_sha ?? undefined,
      titleAuto: row.title_auto !== 0,
      autoPublishConfigured: false,
      latestRevision: this.latestRevision(),
      activeRevision: this.activeRevision(),
    };
  }

  protected getRoom(): RoomInfo {
    const room = this.getRoomOrNull();

    if (!room) {
      throw new Error("Room has not been initialized");
    }

    return room;
  }

  protected setRoomStatus(status: RoomInfo["agentStatus"]) {
    this.ctx.storage.sql.exec("UPDATE relay_room SET agent_status = ? WHERE singleton = 1", status);
    this.broadcast({ type: "room", room: this.getRoom() });
  }

  protected setRoomTitle(title: string, { auto = false } = {}) {
    this.ctx.storage.sql.exec(
      "UPDATE relay_room SET title = ?, title_auto = ? WHERE singleton = 1",
      title,
      auto ? 1 : 0,
    );
    this.broadcast({ type: "room", room: this.getRoom() });
  }

  protected hasEvent(id: string): boolean {
    return (
      this.ctx.storage.sql
        .exec<SqlCountRow>("SELECT COUNT(*) AS count FROM relay_events WHERE id = ?", id)
        .one().count > 0
    );
  }

  protected getBrief(): ImplementationBrief {
    const row = this.ctx.storage.sql
      .exec<BriefRow>("SELECT * FROM relay_brief WHERE singleton = 1")
      .one();

    return {
      objective: row.objective,
      constraints: z.array(z.string()).parse(JSON.parse(row.constraints_json)),
      validation: z.array(z.string()).parse(JSON.parse(row.validation_json)),
      revision: row.revision,
      review: {
        status: row.review_status,
        round: row.review_round,
        startedAt: row.review_started_at ?? undefined,
        startedBy: row.review_started_by_json
          ? actorSchema.parse(JSON.parse(row.review_started_by_json))
          : undefined,
        resolvedAt: row.review_resolved_at ?? undefined,
        resolvedBy: row.review_resolved_by_json
          ? actorSchema.parse(JSON.parse(row.review_resolved_by_json))
          : undefined,
      },
      reviewComments: this.getBriefReviewComments(),
      updatedAt: row.updated_at ?? undefined,
      updatedBy: row.updated_by_json
        ? actorSchema.parse(JSON.parse(row.updated_by_json))
        : undefined,
    };
  }

  protected getBriefReviewComments(): BriefReviewComment[] {
    return this.ctx.storage.sql
      .exec<BriefReviewCommentRow>(
        "SELECT * FROM relay_brief_review_comments ORDER BY created_at ASC LIMIT 100",
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        round: row.review_round,
        text: row.text,
        actor: actorSchema.parse(JSON.parse(row.actor_json)),
        createdAt: row.created_at,
      }));
  }

  protected insertBriefReviewComment(
    round: number,
    text: string,
    participant: SocketAttachment["participant"],
    createdAt: number,
  ) {
    this.ctx.storage.sql.exec(
      "INSERT INTO relay_brief_review_comments (id, review_round, text, actor_json, created_at) VALUES (?, ?, ?, ?, ?)",
      crypto.randomUUID(),
      round,
      text,
      JSON.stringify(participant),
      createdAt,
    );
  }

  protected getDecisions(): RoomDecision[] {
    return this.ctx.storage.sql
      .exec<DecisionRow>(
        "SELECT * FROM relay_decisions ORDER BY created_at DESC LIMIT ?",
        SNAPSHOT_DECISION_LIMIT,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        text: row.text,
        rationale: row.rationale ?? undefined,
        sourceEventID: row.source_event_id ?? undefined,
        actor: actorSchema.parse(JSON.parse(row.actor_json)),
        createdAt: row.created_at,
      }));
  }

  protected snapshot(viewer?: RoomViewer): RoomSnapshot {
    const events = this.getEvents();

    return {
      type: "snapshot",
      viewer,
      room: this.getRoom(),
      models: this.configuredOpenCodeModels(),
      participants: this.getParticipants(),
      events,
      permissions: this.getPermissions(),
      queue: this.getQueue(),
      brief: this.getBrief(),
      decisions: this.getDecisions(),
    };
  }

  protected async availableOpenCodeModels() {
    const allowlist = new Set(openCodeModelAllowlist(this.env));
    const fallbackModels = this.configuredOpenCodeModels();

    if (!this.runner) {
      return fallbackModels;
    }

    const models = await this.runner.models().catch((error) => {
      // eslint-disable-next-line no-console -- Keep server diagnostics when provider model discovery fails.
      console.warn("OpenCode model catalog unavailable", error);

      return [];
    });

    const allowed = allowlist.size ? models.filter((model) => allowlist.has(model.id)) : models;

    return allowed.length ? allowed : fallbackModels;
  }

  protected configuredOpenCodeModels() {
    return configuredOpenCodeModels(this.env, this.getRoom().model);
  }

  protected broadcastPresence() {
    this.broadcast({ type: "presence", participants: this.getParticipants() });
  }

  protected broadcastPlanning() {
    this.broadcast({
      type: "planning",
      brief: this.getBrief(),
      decisions: this.getDecisions(),
    });
  }

  private async activeSession(attachment: z.infer<typeof socketAttachmentSchema>) {
    const sub = attachment.participant.id.slice("sidequest:".length);

    const active = await this.env.AUTH_DB?.prepare(
      "SELECT 1 FROM session s JOIN account a ON a.userId=s.userId WHERE s.id=? AND julianday(s.expiresAt)>julianday(?) AND a.providerId=? AND a.accountId=?",
    )
      .bind(attachment.sessionId, new Date().toISOString(), "sidequest", sub)
      .first();

    return Boolean(active) && participantRole(sub, this.env) === attachment.participant.role;
  }

  private readonly broadcasts = new RoomBroadcasts();

  protected broadcast(message: ServerMessage, batchStream = false) {
    const serialized = JSON.stringify(message);

    for (const socket of this.ctx.getWebSockets()) {
      try {
        const attachment = admittedSocket(socket);

        if (!attachment) {
          socket.close(4000, "Rejoin the room");
          continue;
        }

        if (!attachment.sessionId) {
          socket.send(serialized);
          continue;
        }

        const flush = this.broadcasts.enqueue(socket, serialized, batchStream, () =>
          this.activeSession(attachment),
        );

        if (flush) {
          this.ctx.waitUntil(flush);
        }
      } catch {
        // The hibernation API owns cleanup for closed sockets.
      }
    }
  }

  protected send(socket: RoomSocket, message: ServerMessage) {
    socket.send(JSON.stringify(message));
  }
}

function hashCode(value: string): number {
  let hash = 0;

  for (let index = 0; index < value.length; index += 1) {
    // eslint-disable-next-line unicorn/prefer-code-point -- Persisted participant colors hash UTF-16 code units; code points would change colors for astral characters.
    hash = (hash << 5) - hash + value.charCodeAt(index);
  }

  // eslint-disable-next-line unicorn/prefer-math-trunc -- Participant colors depend on signed 32-bit overflow, not numeric truncation.
  return hash | 0;
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function unwrapNativeEvent(value: JsonRecord): JsonRecord {
  const nested = asRecord(value.event);

  return z.string().safeParse(value.type).success || !Object.keys(nested).length ? value : nested;
}

function normalizeNativeEvent(value: JsonRecord): JsonRecord {
  const type = z.string().catch("").parse(value.type);

  return type.startsWith("session.next.")
    ? { ...value, type: type.replace("session.next.", "session.") }
    : value;
}

function asRecord(value: JsonValue | undefined): JsonRecord {
  return jsonRecord(value);
}

function pullRequestEventText(
  login: string,
  revision: number,
  result: PullRequestResult,
  existing: ExistingPullRequest | undefined,
): string {
  if (!existing) {
    return `@${login} created pull request #${result.number}`;
  }

  if (existing.number === result.number) {
    return `@${login} published revision ${revision} to pull request #${result.number}`;
  }

  return `@${login} created pull request #${result.number} because #${existing.number} is no longer open`;
}

function cleanPullRequestText(
  value: string | undefined,
  fallback: string,
  maximum: number,
): string {
  const normalized = textOrFallback(value?.trim(), fallback);

  if (!normalized || normalized.length > maximum || normalized.includes("\0")) {
    throw new Error(
      `Pull request text must be between 1 and ${maximum.toLocaleString()} characters`,
    );
  }

  return normalized;
}
