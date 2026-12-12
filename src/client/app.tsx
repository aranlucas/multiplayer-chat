import { avatarStyle } from "./avatar-style";
import { usePreviewHandoff } from "./use-preview-handoff";
import type { Participant, QueuedPrompt } from "../shared/protocol";
import { useEffect, useRef, useState } from "react";
import { useRoom } from "./use-room";
import { useGitHub } from "./use-github";
import { createThread, type RelayBootstrap } from "./room-bootstrap";
import { ActivityRail } from "./components/activity-rail";
import { CollaborationRail } from "./components/collaboration-rail";
import { Composer } from "./components/composer";
import { Header } from "./components/header";
import { MobileTabs } from "./components/mobile-tabs";
import { mobileTabSchema, type MobileTab } from "../shared/handoff";
import { Transcript } from "./components/transcript";
import { ImplementationBrief } from "./components/implementation-brief";
import { draftStorageKey, readDraft, writeDraft } from "./draft-storage";

export interface AppDependencies {
  useRoom: typeof useRoom;
  useGitHub: typeof useGitHub;
  usePreviewHandoff: typeof usePreviewHandoff;
}

interface AppProps {
  bootstrap: RelayBootstrap;
  dependencies?: AppDependencies;
}

interface RoomSessionProps extends AppProps {
  draftKey: string;
}

interface MobilePeopleProps {
  participants: Participant[];
}

interface MobileQueueProps {
  queue: QueuedPrompt[];
}

const connectionAnnouncement = {
  connected: "Connected to shared session",
  connecting: "Connecting to shared session",
  reconnecting: "Reconnecting to shared session",
  offline: "Reconnecting to shared session",
};

const defaultDependencies: AppDependencies = { useRoom, useGitHub, usePreviewHandoff };

export function App(props: AppProps) {
  const { controlOrigin, roomID, identity } = props.bootstrap;
  const draftKey = draftStorageKey(controlOrigin, roomID, identity.id);

  return <RoomSession key={draftKey} draftKey={draftKey} {...props} />;
}

function RoomSession({
  bootstrap,
  dependencies = defaultDependencies,
  draftKey,
}: RoomSessionProps) {
  const { roomID, identity, controlOrigin } = bootstrap;
  const { state, actions } = dependencies.useRoom(roomID, identity, controlOrigin);
  const github = dependencies.useGitHub(roomID, controlOrigin);

  const [selectedID, setSelectedID] = useState<string | undefined>(
    () =>
      bootstrap.resumeState?.selectedID ??
      window.sessionStorage.getItem(`relay:${roomID}:selected`) ??
      undefined,
  );

  const [mobileTab, setMobileTab] = useState<MobileTab>(() => {
    if (bootstrap.resumeState?.mobileTab) {
      return bootstrap.resumeState.mobileTab;
    }

    const stored = window.sessionStorage.getItem(`relay:${roomID}:mobile-tab`);

    return mobileTabSchema.catch("transcript").parse(stored);
  });

  const [draft, setDraft] = useState(() =>
    bootstrap.draftStorageFailed ? (bootstrap.resumeState?.draft ?? "") : readDraft(draftKey),
  );

  const [draftStorageFailed, setDraftStorageFailed] = useState(
    bootstrap.draftStorageFailed ?? false,
  );

  function changeDraft(text: string) {
    setDraft(text);
    setDraftStorageFailed(!writeDraft(draftKey, text));
  }

  const handoff = dependencies.usePreviewHandoff({
    roomID,
    controlOrigin,
    identity,
    draft,
    selectedID,
    mobileTab,
    revision: state.room?.latestRevision,
  });

  const { transitioning } = handoff;
  const attemptedPublication = useRef<string | undefined>(undefined);
  const previousGithubError = useRef<string | undefined>(undefined);
  const pendingPermission = state.permissions.find((permission) => permission.status === "pending");
  const canApprove = identity.role === "maintainer";
  const authenticated = github.state.authenticated;
  const creating = github.state.creating;
  const githubError = github.state.error;
  const createPullRequest = github.createPullRequest;
  const agentStatus = state.room?.agentStatus;
  const autoPublishConfigured = state.room?.autoPublishConfigured;
  const workspaceRevision = state.room?.workspaceRevision;
  const publishedWorkspaceRevision = state.room?.publishedWorkspaceRevision;
  const repository = state.room?.repository;
  const branch = state.room?.branch;

  useEffect(() => {
    if (previousGithubError.current && !githubError && !creating) {
      attemptedPublication.current = undefined;
    }

    previousGithubError.current = githubError;

    if (
      !authenticated ||
      creating ||
      agentStatus !== "idle" ||
      autoPublishConfigured ||
      workspaceRevision === undefined ||
      publishedWorkspaceRevision === undefined ||
      repository === undefined ||
      branch === undefined ||
      workspaceRevision <= publishedWorkspaceRevision
    ) {
      return;
    }

    const publicationKey = `${roomID}:${repository}:${branch}:${workspaceRevision}`;

    if (attemptedPublication.current === publicationKey) {
      return;
    }

    if (githubError && attemptedPublication.current === undefined) {
      return;
    }

    attemptedPublication.current = publicationKey;
    void createPullRequest();
  }, [
    authenticated,
    creating,
    githubError,
    createPullRequest,
    roomID,
    agentStatus,
    autoPublishConfigured,
    workspaceRevision,
    publishedWorkspaceRevision,
    repository,
    branch,
  ]);

  function reply(id: string, response: "once" | "reject") {
    actions.reply(id, response);
  }

  async function handlePullRequest() {
    if (state.room?.pullRequestURL) {
      window.open(state.room.pullRequestURL, "_blank", "noopener,noreferrer");

      return;
    }

    if (!github.state.authenticated) {
      github.connect();

      return;
    }

    await github.createPullRequest();
  }

  return (
    <div className="app-shell">
      <a className="skip-link" href="#room-content">
        Skip to conversation
      </a>
      <Header
        room={state.room}
        models={state.models}
        participants={state.participants}
        connection={state.connection}
        githubConfigured={github.state.configured}
        githubLogin={github.state.user?.login}
        creatingPullRequest={github.state.creating}
        pullRequestURL={state.room?.pullRequestURL}
        onPullRequest={() => {
          void handlePullRequest();
        }}
        onNewThread={createThread}
        onPause={actions.pause}
        canConfigure={identity.role === "maintainer"}
        onConfigure={actions.configureRepository}
        onConfigureModel={actions.configureModel}
        onRenameRoom={actions.renameRoom}
      />
      <p className="mobile-workspace-context">
        <span>{state.room?.repository ?? "Loading repository…"}</span>
        <code>{state.room?.branch}</code>
      </p>
      <MobileTabs
        active={mobileTab}
        participants={state.participants.length}
        queued={state.queue.length}
        decisions={state.decisions.length}
        onChange={setMobileTab}
      />
      <ActivityRail events={state.events} selectedID={selectedID} onSelect={setSelectedID} />
      <main id="room-content" tabIndex={-1} className={`main-column mobile-tab-${mobileTab}`}>
        {mobileTab === "brief" ? (
          <ImplementationBrief
            brief={state.brief}
            decisions={state.decisions}
            canEdit={canApprove}
            selectedEventID={selectedID}
            onSelectEvent={(id) => {
              setSelectedID(id);
              setMobileTab("transcript");
            }}
            onUpdate={actions.updateBrief}
            onDecision={actions.createDecision}
            onStartReview={actions.startBriefReview}
            onReviewComment={actions.commentOnBrief}
            onResolveReview={actions.resolveBriefReview}
            mobile
          />
        ) : mobileTab === "people" ? (
          <MobilePeople participants={state.participants} />
        ) : mobileTab === "queue" ? (
          <MobileQueue queue={state.queue} />
        ) : (
          <Transcript
            events={state.events}
            selectedID={selectedID}
            pendingPermission={pendingPermission}
            canApprove={canApprove}
            onReply={reply}
            onQuestionReply={actions.answerQuestion}
            onQuestionCancel={actions.dismissQuestion}
          />
        )}
        {draftStorageFailed ? (
          <p className="draft-storage-warning" role="status">
            Browser storage is unavailable. Your draft stays here while this tab is open; copy it
            before reloading.
          </p>
        ) : null}
        <Composer
          disabled={state.connection !== "connected" || transitioning}
          text={draft}
          onTextChange={changeDraft}
          onSend={actions.prompt}
        />
      </main>
      <CollaborationRail
        participants={state.participants}
        queue={state.queue}
        permissions={state.permissions}
        events={state.events}
        canApprove={canApprove}
        onReply={reply}
        brief={state.brief}
        decisions={state.decisions}
        selectedEventID={selectedID}
        onSelectEvent={setSelectedID}
        onUpdateBrief={actions.updateBrief}
        onDecision={actions.createDecision}
        onStartReview={actions.startBriefReview}
        onReviewComment={actions.commentOnBrief}
        onResolveReview={actions.resolveBriefReview}
      />
      {state.error || github.state.error ? (
        <div role="alert" className="error-toast">
          {state.error ?? github.state.error}
        </div>
      ) : null}
      {handoff.error ? (
        <div role="alert" className="error-toast">
          {handoff.error}{" "}
          <button type="button" onClick={handoff.retry}>
            Retry preview
          </button>
        </div>
      ) : null}
      {transitioning ? (
        <div className="room-transition" role="status">
          <span className="transition-pulse" />
          Preview ready. Moving this room to revision {state.room?.latestRevision?.sequence}…
        </div>
      ) : null}
      <div className="sr-only" aria-live="polite">
        {connectionAnnouncement[state.connection]}
      </div>
    </div>
  );
}

function MobilePeople({ participants }: MobilePeopleProps) {
  return (
    <section className="mobile-panel">
      <h1>Participants</h1>
      {participants.map((participant) => (
        <div className="mobile-person" key={participant.id}>
          <span className="avatar" style={avatarStyle(participant.color)}>
            {participant.name.charAt(0).toUpperCase()}
          </span>
          <div>
            <strong>{participant.name}</strong>
            <span>{participant.role}</span>
          </div>
          <em>{participant.online ? "Online" : "Away"}</em>
        </div>
      ))}
    </section>
  );
}

function MobileQueue({ queue }: MobileQueueProps) {
  return (
    <section className="mobile-panel">
      <h1>Queued follow-ups</h1>
      {queue.map((item) => (
        <div className="mobile-queue-item" key={item.eventID}>
          <strong>{item.participant.name}</strong>
          <p>{item.text}</p>
        </div>
      ))}
      {!queue.length ? <p className="empty-copy">Nothing queued yet.</p> : null}
    </section>
  );
}
