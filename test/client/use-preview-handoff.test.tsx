// @vitest-environment jsdom
import { z } from "zod";
import { deferred } from "../server/fixtures/deferred";
import { StrictMode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomRevision } from "@/shared/protocol";
import { seenStorageKey, writeSeen } from "@/client/catch-up-session";
import { usePreviewHandoff } from "@/client/use-preview-handoff";

const revision: RoomRevision = {
  id: "revision-2",
  sequence: 2,
  workspaceRevision: 2,
  commitSHA: "abc",
  status: "ready",
  previewURL: "https://preview.example",
  createdAt: 1,
  updatedAt: 1,
};

const options = {
  roomID: "room-1",
  controlOrigin: "https://control.example",
  revision,
  identity: { id: "person-1", name: "QA", role: "maintainer" as const, color: "blue" },
  draft: "Keep this unsent draft",
  mobileTab: "brief" as const,
  selectedID: "event-1",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});

describe("preview handoff", () => {
  it("survives room updates and preserves the draft with one request in Strict Mode", async () => {
    let resolveResponse!: (value: Response) => void;

    const response = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });

    const fetcher = vi.fn<typeof fetch>().mockReturnValue(response);
    vi.stubGlobal("fetch", fetcher);

    writeSeen(seenStorageKey(options.controlOrigin, options.roomID, options.identity.id), {
      seq: 7,
      at: 70,
    });

    const { result, rerender } = renderHook(usePreviewHandoff, {
      initialProps: options,
      wrapper: StrictMode,
    });

    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    rerender({ ...options, revision: { ...revision, activatedAt: 2 } });
    const init = fetcher.mock.calls[0][1];
    expect(init?.credentials).toBe("include");
    expect(init?.signal?.aborted).toBe(false);
    expect(result.current.transitioning).toBe(true);
    expect(JSON.parse(z.string().parse(init?.body))).toEqual({
      participant: options.identity,
      currentOrigin: window.location.origin,
      clientState: {
        draft: options.draft,
        selectedID: options.selectedID,
        mobileTab: "brief",
        seen: { seq: 7, at: 70 },
      },
    });
    await act(async () => {
      await Promise.resolve();
      resolveResponse(Response.json({ url: "https://preview.example/#handoff=token" }));
    });
    expect(sessionStorage.getItem("relay:room-1:draft")).toBe(options.draft);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("moves a participant even after another participant activated the revision", async () => {
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(new Promise(() => {}));
    vi.stubGlobal("fetch", fetcher);
    renderHook(() => usePreviewHandoff({ ...options, revision: { ...revision, activatedAt: 2 } }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
  });

  it("unlocks the composer and ignores a late response when a preview stops being ready", async () => {
    const pending = deferred<Response>();
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(pending.promise);
    vi.stubGlobal("fetch", fetcher);
    const { result, rerender } = renderHook(usePreviewHandoff, { initialProps: options });
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    rerender({ ...options, revision: { ...revision, status: "failed" } });
    expect(result.current.transitioning).toBe(false);

    await act(async () => {
      pending.resolve(Response.json({ url: "https://preview.example/#obsolete" }));
      await pending.promise;
    });
    expect(sessionStorage.getItem("relay:room-1:draft")).toBeNull();
    expect(result.current.error).toBeUndefined();
  });

  it("offers a retry after a failed transfer", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("Network unavailable"))
      .mockReturnValue(new Promise(() => {}));

    vi.stubGlobal("fetch", fetcher);
    const { result } = renderHook(() => usePreviewHandoff(options));
    await waitFor(() => expect(result.current.error).toBe("Network unavailable"));
    expect(result.current.transitioning).toBe(false);
    act(() => result.current.retry());
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(result.current.error).toBeUndefined();
  });

  it("does not transfer again when already on the preview origin", async () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    await act(async () => {
      await Promise.resolve();
      renderHook(() =>
        usePreviewHandoff({
          ...options,
          revision: { ...revision, previewURL: window.location.origin },
        }),
      );
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
