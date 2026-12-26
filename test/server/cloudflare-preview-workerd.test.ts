import { afterEach, expect, inject, it, vi } from "vitest";
import { cloudflarePreviewLookup } from "@/server/cloudflare-preview";

afterEach(() => vi.restoreAllMocks());

/** Sends the lookup's own request options through the Workers runtime, to a local stand-in. */
function lookupThrough(cloudflarePath: string) {
  const origin = inject("previewOrigin");
  const workersFetch = globalThis.fetch.bind(globalThis);

  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);

    const deployments =
      "https://api.cloudflare.com/client/v4/accounts/synthetic-account/workers/workers/synthetic-worker/previews/relay%2Fbranch/deployments?per_page=100";

    return workersFetch(
      url.href === deployments ? `${origin}${cloudflarePath}` : `${origin}${url.pathname}`,
      init,
    );
  });

  const lookup = cloudflarePreviewLookup({
    CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
    RELAY_PREVIEW_WORKER_NAME: "synthetic-worker",
    RELAY_PREVIEW_API_TOKEN: "synthetic-preview-token",
  });

  return lookup?.("relay/branch", "synthetic-sha");
}

// Node accepts fetch options that the Workers runtime refuses, so this must run in workerd.
it("finds the preview of the published commit", async () => {
  await expect(lookupThrough("/deployments")).resolves.toEqual({
    deploymentID: "deployment-1",
    previewURL: "https://preview.example",
  });
});

it("fails on a redirect and never sends the API token to its target", async () => {
  await expect(lookupThrough("/redirect")).rejects.toThrow("HTTP 302");

  const followed = await globalThis.fetch(
    new URL("/redirect-followed-with", inject("previewOrigin")),
  );

  await expect(followed.json()).resolves.toBeNull();
});
