import { avatarStyle } from "../avatar-style";
import {
  Check,
  ChevronDown,
  Cpu,
  GitBranch,
  GitPullRequest,
  LoaderCircle,
  LogOut,
  MessageSquarePlus,
  Pause,
  Share2,
  Zap,
} from "lucide-react";
import { useState } from "react";
import {
  DEFAULT_BRANCH,
  DEFAULT_REPOSITORY,
  type Participant,
  type OpenCodeModelOption,
  type RoomInfo,
} from "../../shared/protocol";

interface HeaderProps {
  room?: RoomInfo;
  models: OpenCodeModelOption[];
  participants: Participant[];
  connection: "connecting" | "connected" | "reconnecting" | "offline";
  githubConfigured: boolean;
  githubLogin?: string;
  creatingPullRequest: boolean;
  pullRequestURL?: string;
  onPullRequest: () => void;
  onNewThread: () => void;
  onPause: () => void;
  /** Absent when this connection has no Relay session to end. */
  onSignOut?: () => void;
  canConfigure: boolean;
  /** Maintainers publish; each push is an explicit click with their own GitHub account. */
  canPublish: boolean;
  canPause: boolean;
  onConfigure: (repository: string, branch: string) => boolean;
  onConfigureModel: (model: string) => boolean;
  onRenameRoom: (title: string) => boolean;
}

export function Header({
  room,
  models,
  participants,
  connection,
  githubConfigured,
  githubLogin,
  creatingPullRequest,
  pullRequestURL,
  onPullRequest,
  onNewThread,
  onPause,
  onSignOut,
  canConfigure,
  canPublish,
  canPause,
  onConfigure,
  onConfigureModel,
  onRenameRoom,
}: HeaderProps) {
  const [copied, setCopied] = useState(false);
  const [shareError, setShareError] = useState<string>();
  const online = participants.filter((participant) => participant.online);
  const running = room?.agentStatus === "running";

  const publishable =
    canPublish && room !== undefined && room.workspaceRevision > room.publishedWorkspaceRevision;

  const state = room?.pullRequestState;
  const closed = state === "merged" || state === "closed";

  const pullRequest = pullRequestAction(
    publishable,
    publishable && closed ? undefined : pullRequestURL,
    githubLogin,
  );

  const stateLabel = state
    ? { open: "Open", merged: "Merged", closed: "Closed" }[state]
    : "Unknown";

  async function share() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setShareError(undefined);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      setShareError("Unable to copy the link. Copy it from your address bar.");
    }
  }

  return (
    <header className="app-header">
      <div className="brand">
        <Zap size={22} strokeWidth={2.1} aria-hidden />
        <span>Relay</span>
      </div>
      <WorkspaceControls
        room={room}
        models={models}
        canConfigure={canConfigure}
        onConfigure={onConfigure}
        onConfigureModel={onConfigureModel}
        onRenameRoom={onRenameRoom}
      />
      <div className="header-spacer" />
      <div className={`agent-state ${running ? "is-running" : ""}`}>
        <span className="status-dot" />
        <span>{roomStatus(connection, room)}</span>
        {room?.workspaceStatus === "ready" && room.workspaceError ? (
          <small role="status" title={room.workspaceError}>
            Partial workspace
          </small>
        ) : null}
      </div>
      <div
        className="header-avatars"
        role="group"
        aria-label={`${online.length} participants online`}
      >
        {online.slice(0, 4).map((participant) => (
          <span
            className="avatar avatar-small"
            key={participant.id}
            style={avatarStyle(participant.color)}
            title={participant.name}
          >
            {participant.name.charAt(0).toUpperCase()}
          </span>
        ))}
      </div>
      <button
        className="header-button new-thread-button"
        type="button"
        aria-label="New thread"
        onClick={onNewThread}
      >
        <MessageSquarePlus size={16} />
        <span>New thread</span>
      </button>
      <button
        className="header-button pr-button"
        type="button"
        aria-label={pullRequest.description}
        aria-describedby={room?.pullRequestURL ? "pr-status" : undefined}
        onClick={onPullRequest}
        disabled={
          creatingPullRequest ||
          (publishable ? !githubConfigured || room.workspaceStatus !== "ready" : !pullRequestURL)
        }
        title={
          publishable && githubLogin
            ? `Push workspace revision ${room.workspaceRevision} to GitHub as @${githubLogin}`
            : githubLogin
              ? `GitHub: @${githubLogin}`
              : "Connect GitHub to create a pull request"
        }
      >
        {creatingPullRequest ? (
          <LoaderCircle className="spin" size={16} />
        ) : (
          <GitPullRequest size={16} />
        )}
        <span>{pullRequest.label}</span>
        {room?.pullRequestURL ? (
          <small
            id="pr-status"
            className="pr-status"
            title={`Last published workspace revision ${room.publishedWorkspaceRevision}`}
          >
            {stateLabel} · r{room.publishedWorkspaceRevision}
          </small>
        ) : null}
      </button>
      {shareError ? <span role="alert">{shareError}</span> : null}
      <button
        className="header-button"
        type="button"
        aria-label={copied ? "Room link copied" : "Share room"}
        onClick={() => {
          void share();
        }}
      >
        {copied ? <Check size={16} /> : <Share2 size={16} />}
        <span>{copied ? "Copied" : "Share"}</span>
      </button>
      <button
        className="header-button pause-button"
        type="button"
        onClick={onPause}
        disabled={!running || !canPause}
      >
        <Pause size={16} />
        <span>Pause agent</span>
      </button>
      {onSignOut ? (
        <button
          className="header-button"
          type="button"
          aria-label="Sign out"
          title="Sign out"
          onClick={onSignOut}
        >
          <LogOut size={16} aria-hidden />
        </button>
      ) : null}
    </header>
  );
}

interface PullRequestAction {
  label: string;
  description: string;
}

function pullRequestAction(
  publishable: boolean,
  pullRequestURL: string | undefined,
  githubLogin: string | undefined,
): PullRequestAction {
  if (publishable && !githubLogin) {
    return { label: "Connect GitHub", description: "Connect GitHub" };
  }

  if (publishable && pullRequestURL) {
    return { label: "Push to PR", description: "Push changes to the pull request" };
  }

  if (publishable || !pullRequestURL) {
    return githubLogin
      ? { label: "Create PR", description: "Create pull request" }
      : { label: "Connect GitHub", description: "Connect GitHub" };
  }

  return { label: "View PR", description: "View pull request" };
}

type WorkspaceEditor = "repository" | "model" | "title";

function WorkspaceControls({
  room,
  models,
  canConfigure,
  onConfigure,
  onConfigureModel,
  onRenameRoom,
}: Pick<
  HeaderProps,
  "room" | "models" | "canConfigure" | "onConfigure" | "onConfigureModel" | "onRenameRoom"
>) {
  const [editor, setEditor] = useState<WorkspaceEditor>();
  const selectedModel = models.find((candidate) => candidate.id === room?.model);
  const running = room?.agentStatus === "running";

  function toggleEditor(next: WorkspaceEditor) {
    setEditor((current) => (current === next ? undefined : next));
  }

  return (
    <>
      <button
        className="header-context repository-context"
        type="button"
        disabled={!canConfigure}
        onClick={() => toggleEditor("repository")}
      >
        <span className="repository-icon">▦</span>
        <span>{room?.repository ?? DEFAULT_REPOSITORY}</span>
        <ChevronDown size={14} aria-hidden />
      </button>
      <div className="header-context branch-context">
        <GitBranch size={16} aria-hidden />
        <span>{room?.branch ?? DEFAULT_BRANCH}</span>
      </div>
      <button
        className="header-context model-context"
        type="button"
        disabled={!canConfigure || !room || running || !models.length}
        aria-expanded={editor === "model"}
        aria-controls="model-editor"
        onClick={() => toggleEditor("model")}
      >
        <Cpu size={15} aria-hidden />
        <span>{selectedModel?.name ?? room?.model ?? "Choose model"}</span>
        <ChevronDown size={14} aria-hidden />
      </button>
      {editor === "model" ? (
        <ModelEditor
          models={models}
          room={room}
          onConfigureModel={onConfigureModel}
          onClose={() => setEditor(undefined)}
        />
      ) : null}
      {editor === "repository" ? (
        <RepositoryEditor
          room={room}
          onConfigure={onConfigure}
          onClose={() => setEditor(undefined)}
        />
      ) : null}
      <button
        className="header-context session-context"
        type="button"
        disabled={!canConfigure || !room}
        aria-label={canConfigure ? "Rename room" : undefined}
        aria-expanded={editor === "title"}
        aria-controls="room-title-editor"
        onClick={() => toggleEditor("title")}
      >
        <span>{room?.titleAuto ? "Untitled thread" : (room?.title ?? "Untitled thread")}</span>
        <ChevronDown size={14} aria-hidden />
      </button>
      {editor === "title" ? (
        <TitleEditor room={room} onRenameRoom={onRenameRoom} onClose={() => setEditor(undefined)} />
      ) : null}
    </>
  );
}

// Move focus into the editor opened by the participant.
function focusEditorField(field: HTMLInputElement | HTMLSelectElement | null) {
  field?.focus();
}

interface EditorProps {
  onClose: () => void;
}

function ModelEditor({
  models,
  room,
  onConfigureModel,
  onClose,
}: Pick<HeaderProps, "models" | "room" | "onConfigureModel"> & EditorProps) {
  const [model, setModel] = useState(room?.model ?? models[0]?.id ?? "");

  function configureModel(event: React.FormEvent) {
    event.preventDefault();

    if (onConfigureModel(model)) {
      onClose();
    }
  }

  return (
    <form id="model-editor" className="model-popover" onSubmit={configureModel}>
      <strong>OpenCode model</strong>
      <label>
        Available from the configured provider
        <select
          value={model}
          onChange={(event) => setModel(event.target.value)}
          ref={focusEditorField}
        >
          {!models.some((candidate) => candidate.id === model) && model ? (
            <option value={model}>{model} (currently unavailable)</option>
          ) : null}
          {models.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.name}
              {candidate.free ? " · Free" : ""}
            </option>
          ))}
        </select>
      </label>
      <small>
        Changing this keeps the room and switches the existing OpenCode session on its next turn.
      </small>
      <div>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" disabled={!model || model === room?.model}>
          Use model
        </button>
      </div>
    </form>
  );
}

function RepositoryEditor({
  room,
  onConfigure,
  onClose,
}: Pick<HeaderProps, "room" | "onConfigure"> & EditorProps) {
  const [repository, setRepository] = useState(room?.repository ?? DEFAULT_REPOSITORY);
  const [branch, setBranch] = useState(room?.branch ?? DEFAULT_BRANCH);

  function configureRepository(event: React.FormEvent) {
    event.preventDefault();

    if (onConfigure(repository.trim(), branch.trim())) {
      onClose();
    }
  }

  return (
    <form className="repository-popover" onSubmit={configureRepository}>
      <strong>GitHub workspace</strong>
      <label>
        Public repository
        <input
          value={repository}
          onChange={(event) => setRepository(event.target.value)}
          placeholder="owner/repository"
          ref={focusEditorField}
        />
      </label>
      <label>
        Branch
        <input
          value={branch}
          onChange={(event) => setBranch(event.target.value)}
          placeholder="main"
        />
      </label>
      <div>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" disabled={!repository.trim() || !branch.trim()}>
          Clone workspace
        </button>
      </div>
    </form>
  );
}

function TitleEditor({
  room,
  onRenameRoom,
  onClose,
}: Pick<HeaderProps, "room" | "onRenameRoom"> & EditorProps) {
  const [title, setTitle] = useState(room?.title ?? "");

  function renameRoom(event: React.FormEvent) {
    event.preventDefault();

    if (onRenameRoom(title.trim())) {
      onClose();
    }
  }

  return (
    <form id="room-title-editor" className="title-popover" onSubmit={renameRoom}>
      <strong>Room title</strong>
      <label>
        Shared with everyone in this room
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={100}
          ref={focusEditorField}
          onFocus={(event) => event.currentTarget.select()}
        />
      </label>
      <div>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" disabled={!title.trim()}>
          Save title
        </button>
      </div>
    </form>
  );
}

function roomStatus(connection: HeaderProps["connection"], room?: RoomInfo) {
  if (connection === "connecting") {
    return "Connecting";
  }

  if (connection === "reconnecting") {
    return "Reconnecting";
  }

  if (room?.workspaceStatus === "cloning") {
    return "Cloning repository";
  }

  if (room?.workspaceStatus === "error") {
    return "Workspace error";
  }

  if (room?.agentStatus === "running") {
    return "Agent running";
  }

  switch (room?.latestRevision?.status) {
    case "waiting":
      return "Preview queued";
    case "building":
      return "Preview building";
    case "ready":
      return `Revision ${room.latestRevision.sequence} live`;
    case undefined:
    case "failed":
      return room?.agentStatus === "paused" ? "Agent paused" : "Agent ready";
  }
}
