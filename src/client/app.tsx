import { avatarStyle } from "./avatar-style";
import { seenStorageKey } from "./catch-up-session";
import { useCatchUp } from "./use-catch-up";
import { usePreviewHandoff } from "./use-preview-handoff";
import type { Participant, QueuedPrompt } from "../shared/protocol";
import { useState } from "react";
import { useRoom, type RoomState } from "./use-room";
import { useGitHub } from "./use-github";
import { rowContaining, storedEventID } from "./coalesce-events";
import { useDecisionForm } from "./use-decision-form";
import { useStartThread } from "./use-start-thread";
import { signOut, type RelayBootstrap } from "./room-bootstrap";
import { ActivityRail } from "./components/activity-rail";
import { CollaborationRail } from "./components/collaboration-rail";
import { CatchUpPanel } from "./components/catch-up-panel";
import { CatchUpToggle } from "./components/catch-up-toggle";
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

interface RoomRefusalProps {
  rejection: NonNullable<RoomState["rejection"]>;
  signInURL: string;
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

  // Before the handoff: it carries what this person has seen, including the event that starts it.
  const catchUp = useCatchUp(state, {
    storageKey: seenStorageKey(controlOrigin, roomID, identity.id),
    handedOff: bootstrap.resumeState !== undefined,
  });

  const decisionForm = useDecisionForm(
    actions.createDecision,
    storedEventID(state.events, selectedID),
  );

  function selectSource(eventID: string) {
    setSelectedID(rowContaining(state.events, eventID)?.id ?? eventID);
  }

  const [revealRequest, setRevealRequest] = useState(0);

  function revealEvent(id: string) {
    setSelectedID(id);
    setMobileTab("transcript");
    setRevealRequest((count) => count + 1);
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

  const thread = useStartThread(controlOrigin);
  const [signOutError, setSignOutError] = useState<string>();
  const { transitioning } = handoff;
  const pendingPermission = state.permissions.find((permission) => permission.status === "pending");
  // The server decides what this connection may do; until it says so, offer nothing.
  const canManage = state.viewer?.canManage ?? false;
  const canPrompt = state.viewer?.canPrompt ?? false;

  // Guests have no session, and only Relay's own origin can end one.
  const canSignOut =
    controlOrigin === window.location.origin &&
    state.viewer?.participant.id.startsWith("sidequest:") === true;

  function endSession() {
    signOut().catch((cause: unknown) => {
      setSignOutError(cause instanceof Error ? cause.message : "Unable to sign out");
    });
  }

  function reply(id: string, response: "once" | "reject") {
    actions.reply(id, response);
  }

  // Nothing is pushed automatically: each push is this maintainer confirming the revision on screen.
  async function handlePullRequest() {
    const room = state.room;

    if (!room) {
      return;
    }

    if (!canManage || room.workspaceRevision <= room.publishedWorkspaceRevision) {
      if (room.pullRequestURL) {
        window.open(room.pullRequestURL, "_blank", "noopener,noreferrer");
      }

      return;
    }

    if (!github.state.authenticated) {
      github.connect();

      return;
    }

    await github.createPullRequest(room.workspaceRevision);
  }

  if (state.rejection) {
    return (
      <RoomRefusal
        rejection={state.rejection}
        signInURL={`${controlOrigin}/api/auth/start?return=${encodeURIComponent("/r/" + roomID)}`}
      />
    );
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
        onNewThread={thread.start}
        onPause={actions.pause}
        onSignOut={canSignOut ? endSession : undefined}
        canConfigure={canManage}
        canPublish={canManage}
        canPause={canPrompt}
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
        onChange={(tab) => {
          catchUp.leave();
          setMobileTab(tab);
        }}
        catchUp={catchUp.tabToggle}
      />
      <ActivityRail
        events={state.events}
        selectedID={selectedID}
        onSelect={setSelectedID}
        action={<CatchUpToggle {...catchUp.railToggle} />}
      />
      <main id="room-content" tabIndex={-1} className={`main-column mobile-tab-${mobileTab}`}>
        {catchUp.panel ? (
          <CatchUpPanel
            {...catchUp.panel}
            onSelect={(id) => {
              revealEvent(id);
              catchUp.makeRoom();
            }}
          />
        ) : null}
        {mobileTab === "brief" ? (
          <ImplementationBrief
            brief={state.brief}
            decisions={state.decisions}
            canEdit={canManage}
            decisionForm={decisionForm}
            onSelectEvent={(id) => {
              selectSource(id);
              setMobileTab("transcript");
            }}
            onUpdate={actions.updateBrief}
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
            revealRequest={revealRequest}
            pendingPermission={pendingPermission}
            canApprove={canManage}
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
        {state.viewer?.notice ? (
          <p className="room-notice" role="note">
            {state.viewer.notice}
          </p>
        ) : null}
        <Composer
          disabled={state.connection !== "connected" || transitioning || !canPrompt}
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
        canApprove={canManage}
        onReply={reply}
        brief={state.brief}
        decisions={state.decisions}
        decisionForm={decisionForm}
        onSelectEvent={selectSource}
        onUpdateBrief={actions.updateBrief}
        onStartReview={actions.startBriefReview}
        onReviewComment={actions.commentOnBrief}
        onResolveReview={actions.resolveBriefReview}
      />
      {state.error || github.state.error || thread.error || signOutError ? (
        <div role="alert" className="error-toast">
          {state.error ?? github.state.error ?? thread.error ?? signOutError}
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

const refusals = {
  "sign-in-required": "Sign in to join this room",
  forbidden: "This page cannot join the room",
  "not-found": "This room does not exist",
};

function RoomRefusal({ rejection, signInURL }: RoomRefusalProps) {
  return (
    <main className="handoff-error">
      <strong>{refusals[rejection.reason]}</strong>
      {rejection.message ? <p>{rejection.message}</p> : null}
      {rejection.reason === "sign-in-required" ? (
        <a href={signInURL}>Sign in with Sidequest</a>
      ) : null}
      <a href="/">Return to Relay</a>
    </main>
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
