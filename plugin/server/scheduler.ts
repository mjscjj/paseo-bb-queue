import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ActiveSendBehavior, AgentQueueDetail } from "../shared/contracts.ts";
import {
  assertNonEmptyPayload,
  type EnqueuePayload,
  type QueueStore,
  type StoredQueuedItem,
} from "./store.ts";

const DEFAULT_TURN_END_GRACE_MS = 650;
const DEFAULT_FRONTEND_HOLD_MAX_WAIT_MS = 8_000;
const DEFAULT_FRONTEND_HOLD_TTL_MS = 60_000;

export interface QueueSchedulerOptions {
  turnEndGraceMs?: number;
  frontendHoldMaxWaitMs?: number;
  frontendHoldTtlMs?: number;
}

export interface AgentSendOptions {
  messageId?: string;
  sessionMode?: string;
  activeTurnBehavior?: ActiveSendBehavior;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: unknown[];
}

export interface AgentSnapshotMinimal {
  id: string;
  status: "initializing" | "idle" | "running" | "error" | "closed";
  pendingPermissions?: readonly unknown[] | null;
}

export interface AgentPort {
  inspect(agentIdOrRef: string): Promise<AgentSnapshotMinimal | null>;
  send(agentId: string, text: string, options?: AgentSendOptions): Promise<void>;
}

export function createPaseoAgentPort(paseo: PluginHandlerContext["paseo"]): AgentPort {
  return {
    async inspect(agentIdOrRef: string) {
      const refreshed = await paseo.agents.ref(agentIdOrRef).refresh();
      return refreshed?.agent ?? null;
    },
    async send(agentId: string, text: string, options?: AgentSendOptions) {
      await paseo.agents.ref(agentId).send(
        text,
        options as Parameters<ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>["send"]>[1],
      );
    },
  };
}

function isAgentIdleAndUnblocked(agent: AgentSnapshotMinimal): boolean {
  return (
    agent.status === "idle" &&
    (agent.pendingPermissions?.length ?? 0) === 0
  );
}

function toSendOptions(
  item: EnqueuePayload | StoredQueuedItem,
  activeTurnBehavior?: ActiveSendBehavior,
): AgentSendOptions {
  return {
    ...(item.messageId ? { messageId: item.messageId } : {}),
    ...(item.sessionMode ? { sessionMode: item.sessionMode } : {}),
    ...(activeTurnBehavior ? { activeTurnBehavior } : {}),
    ...(item.images && item.images.length > 0 ? { images: item.images } : {}),
    ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
  };
}

export class QueueScheduler {
  private readonly store: QueueStore;
  private readonly inFlight = new Set<string>();
  private readonly frontendHolds = new Map<string, number>();
  private readonly pendingDrainTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly turnEndGraceMs: number;
  private readonly frontendHoldMaxWaitMs: number;
  private readonly frontendHoldTtlMs: number;

  constructor(store: QueueStore, options: QueueSchedulerOptions = {}) {
    this.store = store;
    this.turnEndGraceMs = options.turnEndGraceMs ?? DEFAULT_TURN_END_GRACE_MS;
    this.frontendHoldMaxWaitMs =
      options.frontendHoldMaxWaitMs ?? DEFAULT_FRONTEND_HOLD_MAX_WAIT_MS;
    this.frontendHoldTtlMs = options.frontendHoldTtlMs ?? DEFAULT_FRONTEND_HOLD_TTL_MS;
  }

  private clearPendingDrainTimer(agentId: string): void {
    const existing = this.pendingDrainTimers.get(agentId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.pendingDrainTimers.delete(agentId);
    }
  }

  hasActiveFrontendHold(agentId: string): boolean {
    const expiresAt = this.frontendHolds.get(agentId);
    if (expiresAt === undefined) return false;
    if (expiresAt <= Date.now()) {
      this.frontendHolds.delete(agentId);
      return false;
    }
    return true;
  }

  setFrontendHold(port: AgentPort, agentId: string, hasFrontendItems: boolean): void {
    if (hasFrontendItems) {
      this.frontendHolds.set(agentId, Date.now() + this.frontendHoldTtlMs);
      return;
    }
    const hadHold = this.frontendHolds.delete(agentId);
    // If a post-turn hold timer was waiting solely for the frontend queue and the user
    // cleared/removed the frontend queue instead of running it, shorten to normal grace window.
    if (hadHold && this.pendingDrainTimers.has(agentId) && this.store.hasReadyItems(agentId)) {
      this.scheduleDrainAfterDelay(port, agentId, this.turnEndGraceMs, false);
    }
  }

  onTurnStarted(agentId: string): void {
    // Another turn (e.g. Paseo native frontend queue or manual prompt) just started;
    // cancel any pending drain timer and wait for its `agent.turn_ended`.
    this.clearPendingDrainTimer(agentId);
  }

  private scheduleDrainAfterDelay(
    port: AgentPort,
    agentId: string,
    delayMs: number,
    expireHoldOnFire: boolean,
  ): void {
    this.clearPendingDrainTimer(agentId);
    const timer = setTimeout(() => {
      this.pendingDrainTimers.delete(agentId);
      if (expireHoldOnFire) {
        this.frontendHolds.delete(agentId);
      }
      void this.drainNext(port, agentId);
    }, delayMs);
    timer.unref?.();
    this.pendingDrainTimers.set(agentId, timer);
  }

  dispose(): void {
    for (const timer of this.pendingDrainTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingDrainTimers.clear();
    this.frontendHolds.clear();
  }

  async submit(
    port: AgentPort,
    agentIdOrRef: string,
    payload: EnqueuePayload,
  ): Promise<{ agentId: string; disposition: "sent_immediately" | "queued" }> {
    assertNonEmptyPayload(payload);
    const agent = await port.inspect(agentIdOrRef);
    if (!agent) {
      throw new Error(`Agent 不存在: ${agentIdOrRef}`);
    }
    const agentId = agent.id;

    if (
      !this.inFlight.has(agentId) &&
      !this.store.hasPendingOrPaused(agentId) &&
      !this.hasActiveFrontendHold(agentId) &&
      isAgentIdleAndUnblocked(agent)
    ) {
      this.inFlight.add(agentId);
      try {
        await port.send(agentId, payload.text, toSendOptions(payload));
        this.store.recordDispatched(agentId, payload.messageId, payload.text);
        return { agentId, disposition: "sent_immediately" };
      } finally {
        this.inFlight.delete(agentId);
      }
    }

    this.store.enqueue(agentId, payload);
    // In case the agent transitioned to idle right before enqueue completed, trigger a safe reconcile check.
    if (!this.hasActiveFrontendHold(agentId) && !this.pendingDrainTimers.has(agentId)) {
      void this.drainNext(port, agentId);
    }
    return { agentId, disposition: "queued" };
  }

  async sendItemNow(
    port: AgentPort,
    agentId: string,
    itemId: string,
    activeTurnBehavior: ActiveSendBehavior = "steer",
  ): Promise<AgentQueueDetail> {
    if (this.inFlight.has(agentId)) {
      throw new Error("该 Agent 正在派发另一条消息，请稍后重试");
    }
    const agent = await port.inspect(agentId);
    if (!agent) {
      throw new Error(`Agent 不存在: ${agentId}`);
    }
    this.clearPendingDrainTimer(agent.id);
    const { item, index } = this.store.takeItemById(agent.id, itemId);
    this.inFlight.add(agent.id);
    try {
      const behavior = agent.status === "running" ? activeTurnBehavior : undefined;
      await port.send(agent.id, item.text, toSendOptions(item, behavior));
      this.store.recordDispatched(agent.id, item.messageId, item.text);
      return this.store.getDetail(agent.id);
    } catch (error) {
      this.store.restoreItemAt(agent.id, item, index);
      throw error;
    } finally {
      this.inFlight.delete(agent.id);
    }
  }

  async onTurnEnded(
    port: AgentPort,
    agentId: string,
    outcome:
      | { kind: "completed" }
      | { kind: "failed"; error: { message: string } }
      | { kind: "canceled"; reason: string },
  ): Promise<void> {
    this.clearPendingDrainTimer(agentId);
    if (outcome.kind === "failed") {
      this.store.pauseIfNonEmpty(agentId, `上一轮执行失败: ${outcome.error.message}`);
      return;
    }
    if (outcome.kind === "canceled") {
      this.store.pauseIfNonEmpty(agentId, `上一轮已取消 (${outcome.reason})`);
      return;
    }
    if (!this.store.hasReadyItems(agentId)) {
      return;
    }
    const hasHold = this.hasActiveFrontendHold(agentId);
    const delayMs = hasHold ? this.frontendHoldMaxWaitMs : this.turnEndGraceMs;
    if (delayMs <= 0) {
      await this.drainNext(port, agentId);
      return;
    }
    this.scheduleDrainAfterDelay(port, agentId, delayMs, hasHold);
  }

  async reconcileIdle(port: AgentPort, agentId: string): Promise<boolean> {
    if (this.pendingDrainTimers.has(agentId) || this.hasActiveFrontendHold(agentId)) {
      return false;
    }
    return this.drainNext(port, agentId);
  }

  async drainNext(port: AgentPort, agentId: string): Promise<boolean> {
    if (this.inFlight.has(agentId) || !this.store.hasReadyItems(agentId)) {
      return false;
    }
    this.clearPendingDrainTimer(agentId);
    this.inFlight.add(agentId);
    try {
      const agent = await port.inspect(agentId);
      if (!agent || !isAgentIdleAndUnblocked(agent)) {
        return false;
      }
      const nextItem = this.store.shiftReady(agentId);
      if (!nextItem) {
        return false;
      }
      try {
        await port.send(agentId, nextItem.text, toSendOptions(nextItem));
        this.store.recordDispatched(agentId, nextItem.messageId, nextItem.text);
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.store.requeueFrontAndPause(agentId, nextItem, `出队发送失败: ${message}`);
        console.error(`[bb-queue] Failed to dispatch queued item for ${agentId}:`, error);
        return false;
      }
    } finally {
      this.inFlight.delete(agentId);
    }
  }
}
