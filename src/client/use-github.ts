import { responseError } from "./response-error";
import { z } from "zod";
import { useCallback, useEffect, useRef, useState } from "react";

interface GitHubUser {
  login: string;
}

interface GitHubState {
  configured: boolean;
  authenticated: boolean;
  creating: boolean;
  user?: GitHubUser;
  error?: string;
}

const initialState: GitHubState = {
  configured: false,
  authenticated: false,
  creating: false,
};

export function useGitHub(roomID: string, controlOrigin = window.location.origin) {
  const [state, setState] = useState(initialState);

  const creatingRef = useRef(false);

  useEffect((): (() => void) | undefined => {
    if (controlOrigin !== window.location.origin) {
      return undefined;
    }

    const controller = new AbortController();
    fetch(`${controlOrigin}/api/auth/github/session`, {
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error("Unable to read the GitHub connection");
        }

        return z
          .object({
            configured: z.boolean(),
            authenticated: z.boolean(),
            user: z.object({ login: z.string() }).optional(),
          })
          .parse(await response.json());
      })
      .then((session) => setState((current) => ({ ...current, ...session })))
      .catch((error) => {
        if (controller.signal.aborted) {
          return;
        }

        setState((current) => ({
          ...current,
          error: errorMessage(error),
        }));
      });

    return () => controller.abort();
  }, [controlOrigin]);

  const connect = useCallback(() => {
    const returnTo = `${window.location.pathname}${window.location.search}`;
    window.location.assign(
      `${controlOrigin}/api/auth/github/start?return=${encodeURIComponent(returnTo)}`,
    );
  }, [controlOrigin]);

  /** Publishes exactly the workspace revision the maintainer reviewed and chose to push. */
  const createPullRequest = useCallback(
    async (workspaceRevision: number): Promise<string | undefined> => {
      if (creatingRef.current) {
        return undefined;
      }

      creatingRef.current = true;
      setState((current) => ({ ...current, creating: true, error: undefined }));

      try {
        const response = await fetch(
          `${controlOrigin}/api/rooms/${encodeURIComponent(roomID)}/pull-requests`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceRevision }),
          },
        );

        if (!response.ok) {
          throw await responseError(response, "Pull request creation failed");
        }

        const result = z
          .object({ pullRequest: z.object({ url: z.string() }) })
          .parse(await response.json());

        setState((current) => ({ ...current, creating: false }));
        creatingRef.current = false;

        return result.pullRequest.url;
      } catch (error) {
        setState((current) => ({
          ...current,
          creating: false,
          error: errorMessage(error),
        }));
        creatingRef.current = false;

        return undefined;
      }
    },
    [controlOrigin, roomID],
  );

  return { state, connect, createPullRequest };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "GitHub request failed";
}
