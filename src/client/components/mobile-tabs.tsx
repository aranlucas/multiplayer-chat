import type { ReactNode } from "react";

import type { MobileTab } from "../../shared/handoff";
import { CatchUpToggle, type CatchUpToggleProps } from "./catch-up-toggle";

interface MobileTabOption {
  id: MobileTab;
  label: string;
  count?: ReactNode;
}

interface MobileTabsProps {
  active: MobileTab;
  participants: number;
  queued: number;
  decisions: number;
  onChange: (tab: MobileTab) => void;
  catchUp: CatchUpToggleProps;
}

export function MobileTabs({
  active,
  participants,
  queued,
  decisions,
  onChange,
  catchUp,
}: MobileTabsProps) {
  // On a phone the open summary covers the tab, so no tab is the one on screen.
  const shown = catchUp.expanded ? undefined : active;

  const tabs: MobileTabOption[] = [
    { id: "transcript", label: "Transcript" },
    { id: "brief", label: "Brief", count: decisions },
    { id: "people", label: "People", count: participants },
    { id: "queue", label: "Queue", count: queued },
  ];

  return (
    <nav className="mobile-tabs" aria-label="Session sections">
      {tabs.map((tab) => (
        <button
          className={shown === tab.id ? "is-active" : ""}
          key={tab.id}
          type="button"
          aria-pressed={shown === tab.id}
          onClick={() => onChange(tab.id)}
        >
          {tab.label} {tab.count !== undefined ? <span>{tab.count}</span> : null}
        </button>
      ))}
      <CatchUpToggle {...catchUp} />
    </nav>
  );
}
