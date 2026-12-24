import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import config from "../../cloudflare.config.ts";

const resolvedConfigSchema = z.object({
  worker: z.object({
    env: z.record(z.string(), z.looseObject({ type: z.string(), value: z.string().optional() })),
  }),
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function workerEnv(mode: string) {
  return resolvedConfigSchema.parse(config({ mode, isPreview: false })).worker.env;
}

it("pnpm dev uses the simulation mode Varlock loads instead of the deployed live mode", () => {
  vi.stubEnv("OPENCODE_MODE", "simulation");

  expect(workerEnv("development").OPENCODE_MODE).toEqual({ type: "secret" });
});

it("pnpm dev keeps deployed values for variables Varlock leaves unset", () => {
  expect(process.env.RAILWAY_SANDBOX_REGION).toBeUndefined();

  expect(workerEnv("development").RAILWAY_SANDBOX_REGION).toEqual({
    type: "text",
    value: "us-west2",
  });
});

it("a production build ignores local variables", () => {
  vi.stubEnv("OPENCODE_MODE", "simulation");

  expect(workerEnv("production").OPENCODE_MODE).toEqual({ type: "text", value: "live" });
});
