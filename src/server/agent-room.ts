import { DurableObject } from "cloudflare:workers";
import { OpenCodeWorkerd } from "@opencode/sdk/workerd";
import { AgentRoomCore } from "./agent-room-core";
import { openCodeConfiguration, type WorkerEnv } from "./opencode";
import { workspaceTools } from "./workspace-tools";

export class AgentRoom extends DurableObject<WorkerEnv> {
  private readonly core: AgentRoomCore;
  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.core = new AgentRoomCore(ctx, env, {
      createHost: (shell, workspace) =>
        OpenCodeWorkerd.create({
          storage: ctx.storage,
          config: openCodeConfiguration(env),
          plugins: [workspaceTools({ shell, workspace })],
        }),
    });
  }
  initialize(...args: Parameters<AgentRoomCore["initialize"]>) {
    return this.core.initialize(...args);
  }
  create(...args: Parameters<AgentRoomCore["create"]>) {
    return this.core.create(...args);
  }
  allowsOrigin(...args: Parameters<AgentRoomCore["allowsOrigin"]>) {
    return this.core.allowsOrigin(...args);
  }
  createPullRequest(...args: Parameters<AgentRoomCore["createPullRequest"]>) {
    return this.core.createPullRequest(...args);
  }
  recordDeployment(...args: Parameters<AgentRoomCore["recordDeployment"]>) {
    return this.core.recordDeployment(...args);
  }
  createLocalPreview(...args: Parameters<AgentRoomCore["createLocalPreview"]>) {
    return this.core.createLocalPreview(...args);
  }
  createHandoff(...args: Parameters<AgentRoomCore["createHandoff"]>) {
    return this.core.createHandoff(...args);
  }
  redeemHandoff(...args: Parameters<AgentRoomCore["redeemHandoff"]>) {
    return this.core.redeemHandoff(...args);
  }
  activateRevision(...args: Parameters<AgentRoomCore["activateRevision"]>) {
    return this.core.activateRevision(...args);
  }
  alarm(...args: Parameters<AgentRoomCore["alarm"]>) {
    return this.core.alarm(...args);
  }
  fetch(...args: Parameters<AgentRoomCore["fetch"]>) {
    return this.core.fetch(...args);
  }
  webSocketMessage(...args: Parameters<AgentRoomCore["webSocketMessage"]>) {
    return this.core.webSocketMessage(...args);
  }
  webSocketClose(...args: Parameters<AgentRoomCore["webSocketClose"]>) {
    return this.core.webSocketClose(...args);
  }
  webSocketError(...args: Parameters<AgentRoomCore["webSocketError"]>) {
    return this.core.webSocketError(...args);
  }
}
