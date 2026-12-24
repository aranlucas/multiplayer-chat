import { sqliteStorage } from "@test/server/fixtures/sqlite-storage";
import { ExecInterruptedError, type ExecResult } from "railway";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RailwayRoomSandbox,
  type SandboxConnection,
  type SandboxExecution,
} from "@/server/railway-sandbox";

interface InterruptedOutput {
  stdout?: string;
  stderr?: string;
}

interface MockSandbox extends SandboxConnection {
  exec: ReturnType<typeof vi.fn<SandboxConnection["exec"]>>;
  refresh: ReturnType<typeof vi.fn<() => Promise<void | SandboxConnection>>>;
}

const databases: ReturnType<typeof sqliteStorage>[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

const successfulResult: ExecResult = {
  exitCode: 0,
  stdout: "README.md\n",
  stderr: "",
  truncated: false,
  timedOut: false,
};

describe("RailwayRoomSandbox.exec", () => {
  it("shares cold starts and reconnects to a sleeping disk without replacing it", async () => {
    const database = sqliteStorage();
    databases.push(database);
    database.sql.exec(
      "CREATE TABLE relay_room (singleton INTEGER PRIMARY KEY, railway_sandbox_id TEXT, workspace_restore_pending INTEGER); INSERT INTO relay_room VALUES (1, NULL, 0);",
    );
    const sandbox = fakeSandbox(fakeExecHandle(successfulResult, "session"));

    const factory = {
      create: vi.fn().mockResolvedValue(sandbox),
      connect: vi.fn().mockResolvedValue(sandbox),
    };

    const room = () =>
      new RailwayRoomSandbox(
        database,
        { RAILWAY_TOKEN: "fake", RAILWAY_ENVIRONMENT_ID: "fake" },
        factory,
      );

    const first = room();
    await Promise.all([first.get(), first.get()]);
    expect(factory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        region: "us-west2",
        sleepAfterIdleMinutes: 10,
        destroyAfterIdleMinutes: 120,
      }),
    );
    sandbox.status = "SLEEPING";
    await expect(room().exec("ls")).resolves.toMatchObject({ stdout: "README.md\n" });
    expect(factory.create).toHaveBeenCalledOnce();
    expect(factory.connect).toHaveBeenCalledWith(sandbox.id, expect.anything());
  });

  it("reattaches an interrupted command without running it twice", async () => {
    const interrupted = execInterrupted({
      stdout: "partial ",
      stderr: "warning ",
    });

    const resumedResult = {
      ...successfulResult,
      stdout: "output\n",
      stderr: "continued\n",
    };

    const sandbox = fakeSandbox(
      fakeExecHandle(interrupted, "exec-session-1"),
      fakeExecHandle(resumedResult, "exec-session-1"),
    );

    const roomSandbox = railwayRoomSandbox(sandbox);

    await expect(roomSandbox.exec("pnpm test")).resolves.toMatchObject({
      ...resumedResult,
      stdout: "partial output\n",
      stderr: "warning continued\n",
      success: true,
    });
    expect(sandbox.exec).toHaveBeenCalledTimes(2);
    expect(sandbox.exec).toHaveBeenNthCalledWith(
      2,
      { sessionName: "exec-session-1" },
      expect.objectContaining({ resumeFromLastRead: true }),
    );
    expect(sandbox.refresh).toHaveBeenCalledTimes(1);
  });

  it("retries an interrupted idempotent command when no durable session is available", async () => {
    const interrupted = new ExecInterruptedError({
      closeCode: 1006,
      reason: "WebSocket disconnected without sending Close frame.",
      stdout: "",
      stderr: "",
    });

    const sandbox = fakeSandbox(
      fakeExecHandle(interrupted, new Error("No durable session")),
      fakeExecHandle(successfulResult, "exec-session-2"),
    );

    const roomSandbox = railwayRoomSandbox(sandbox);

    await expect(
      roomSandbox.exec("rg --files", { retryOnInterrupted: true }),
    ).resolves.toMatchObject({
      ...successfulResult,
      success: true,
    });
    expect(sandbox.exec).toHaveBeenCalledTimes(2);
    expect(sandbox.exec).toHaveBeenNthCalledWith(2, "rg --files", expect.any(Object));
    expect(sandbox.refresh).toHaveBeenCalledTimes(1);
  });

  it("does not retry commands unless the caller declares them idempotent", async () => {
    const interrupted = new ExecInterruptedError({
      closeCode: 1006,
      reason: "WebSocket disconnected without sending Close frame.",
      stdout: "partial output",
      stderr: "",
    });

    const sandbox = fakeSandbox(
      fakeExecHandle(interrupted, new Error("No durable session")),
      fakeExecHandle(successfulResult, "exec-session-2"),
    );

    const roomSandbox = railwayRoomSandbox(sandbox);

    await expect(roomSandbox.exec("pnpm test")).rejects.toBe(interrupted);
    expect(sandbox.exec).toHaveBeenCalledTimes(1);
    expect(sandbox.refresh).not.toHaveBeenCalled();
  });

  it("does not retry against a sandbox that is no longer running", async () => {
    const interrupted = new ExecInterruptedError({
      closeCode: 1006,
      reason: "WebSocket disconnected without sending Close frame.",
      stdout: "",
      stderr: "",
    });

    const sandbox = fakeSandbox(
      fakeExecHandle(interrupted, "exec-session-1"),
      fakeExecHandle(successfulResult, "exec-session-2"),
    );

    sandbox.refresh.mockImplementation(() => {
      Object.defineProperty(sandbox, "status", { value: "DESTROYED" });

      return Promise.resolve(sandbox);
    });
    const roomSandbox = railwayRoomSandbox(sandbox);

    await expect(roomSandbox.exec("rg --files", { retryOnInterrupted: true })).rejects.toBe(
      interrupted,
    );
    expect(sandbox.exec).toHaveBeenCalledTimes(1);
    expect(sandbox.refresh).toHaveBeenCalledTimes(1);
  });
});

function fakeSandbox(...handles: SandboxExecution[]) {
  const exec = vi.fn((..._args: Parameters<SandboxConnection["exec"]>) => {
    const handle = handles.shift();

    if (!handle) {
      throw new Error("Unexpected execution");
    }

    return handle;
  });

  const refresh = vi.fn<() => Promise<void | SandboxConnection>>().mockResolvedValue(undefined);

  const sandbox: MockSandbox = {
    id: "sandbox-1",
    status: "RUNNING",
    exec,
    refresh,
    files: { read: vi.fn(), write: vi.fn(), list: vi.fn(), stat: vi.fn() },
  };

  return sandbox;
}

function fakeExecHandle(
  outcome: ExecResult | Error,
  sessionName: string | Error,
): SandboxExecution {
  const result = outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);

  return Object.assign(result, {
    sessionName:
      sessionName instanceof Error ? Promise.reject(sessionName) : Promise.resolve(sessionName),
    kill: vi.fn().mockResolvedValue(true),
    detach: vi.fn().mockResolvedValue(undefined),
    result: () => result,
  });
}

function execInterrupted({
  stdout = "",
  stderr = "",
}: InterruptedOutput = {}): ExecInterruptedError {
  return new ExecInterruptedError({
    closeCode: 1006,
    reason: "WebSocket disconnected without sending Close frame.",
    stdout,
    stderr,
  });
}

function railwayRoomSandbox(sandbox: SandboxConnection): RailwayRoomSandbox {
  const database = sqliteStorage();
  database.sql.exec(
    "CREATE TABLE relay_room (singleton INTEGER PRIMARY KEY, railway_sandbox_id TEXT, workspace_restore_pending INTEGER); INSERT INTO relay_room VALUES (1, NULL, 0);",
  );
  databases.push(database);
  const storage = { sql: database.sql };

  const sandboxFactory = {
    connect: vi.fn().mockResolvedValue(sandbox),
    create: vi.fn().mockResolvedValue(sandbox),
  };

  return new RailwayRoomSandbox(
    storage,
    {
      RAILWAY_TOKEN: "railway-test-token",
      RAILWAY_ENVIRONMENT_ID: "railway-test-environment",
    },
    sandboxFactory,
  );
}
