import { createServer } from "node:http";
import type { TestProject } from "vitest/node";
import { z } from "zod";

/**
 * A real HTTP readiness endpoint, kept outside the Workers test isolate. It also stands in for the
 * Cloudflare API: `/redirect` answers with a redirect to `/redirected`, and `/redirect-followed-with`
 * tells which credentials that target got, or null when nothing followed the redirect.
 */
export default async function setup({ provide }: TestProject) {
  let redirected: string | null = null;

  const preview = createServer((request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { Location: "/redirected" }).end();

      return;
    }

    if (request.url === "/redirected") {
      redirected = request.headers.authorization ?? "no credentials";
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ success: true, result: [] }));

      return;
    }

    if (request.url === "/redirect-followed-with") {
      response.end(JSON.stringify(redirected));

      return;
    }

    if (request.method === "GET" && request.url === "/deployments") {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          success: request.headers.authorization === "Bearer synthetic-preview-token",
          result: [
            {
              id: "deployment-1",
              annotations: { "workers/commit_sha": "synthetic-sha" },
              urls: ["https://preview.example"],
            },
          ],
        }),
      );

      return;
    }

    if (request.method !== "GET" || request.url !== "/__relay/ready") {
      response.writeHead(404).end();

      return;
    }

    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ ready: true, roomProtocol: 1, commitSHA: "synthetic-sha" }));
  });

  await new Promise<void>((resolve, reject) => {
    preview.once("error", reject);
    preview.listen(0, "127.0.0.1", resolve);
  });

  const address = z.object({ port: z.number() }).parse(preview.address());

  provide("previewOrigin", `http://127.0.0.1:${address.port}`);

  return () =>
    new Promise<void>((resolve, reject) => {
      preview.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
}
