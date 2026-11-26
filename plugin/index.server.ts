import { homedir } from "node:os";
import path from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  BB_PLUGIN_ID,
  clearQueueRpc,
  enqueueManualRpc,
  getAgentQueueRpc,
  ingestRpc,
  listQueueSummariesRpc,
  moveQueueItemRpc,
  removeQueueItemRpc,
  sendQueueItemNowRpc,
  setFrontendQueueHoldRpc,
  setQueuePausedRpc,
  updateQueueItemRpc,
} from "./shared/contracts.ts";
import { createPaseoAgentPort, QueueScheduler } from "./server/scheduler.ts";
import { QueueStore, stripBbPrefix, stripOptionalBbPrefix } from "./server/store.ts";

const RECONCILE_INTERVAL_MS = 5_000;

function resolveQueueStoragePath(): string {
  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", BB_PLUGIN_ID, "queues.json");
}

export default function contribute(server: PluginServerContext) {
  const store = new QueueStore(resolveQueueStoragePath());
  const scheduler = new QueueScheduler(store);
  let lastReconcileAt = 0;

  const maybeReconcileReady = (paseo: PluginHandlerContext["paseo"]) => {
    const readyIds = store.listReadyAgentIds();
    if (readyIds.length === 0) return;
    const now = Date.now();
    if (now - lastReconcileAt < RECONCILE_INTERVAL_MS) return;
    lastReconcileAt = now;
    const port = createPaseoAgentPort(paseo);
    for (const agentId of readyIds) {
      void scheduler.reconcileIdle(port, agentId);
    }
  };

  server.handle(ingestRpc, async (input, { paseo }) => {
    try {
      const cleanText = stripBbPrefix(input.text);
      const port = createPaseoAgentPort(paseo);
      const result = await scheduler.submit(port, input.agentId, {
        text: cleanText,
        messageId: input.messageId,
        images: input.images,
        attachments: input.attachments,
        sessionMode: input.sessionMode,
      });
      return {
        agentId: result.agentId,
        accepted: true,
        ...(result.disposition === "queued" ? { deliveryStatus: "queued" as const } : {}),
        error: null,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        agentId: input.agentId,
        accepted: false,
        error: message,
      };
    }
  });

  server.handle(setFrontendQueueHoldRpc, ({ agentId, hasFrontendItems }, { paseo }) => {
    scheduler.setFrontendHold(createPaseoAgentPort(paseo), agentId, hasFrontendItems);
    return { ok: true };
  });

  server.handle(listQueueSummariesRpc, (_input, { paseo }) => {
    maybeReconcileReady(paseo);
    return {
      summaries: store.getSummaries(),
    };
  });

  server.handle(getAgentQueueRpc, ({ agentId }, { paseo }) => {
    maybeReconcileReady(paseo);
    return store.getDetail(agentId);
  });

  server.handle(enqueueManualRpc, async ({ agentId, text }, { paseo }) => {
    const port = createPaseoAgentPort(paseo);
    const cleanText = stripOptionalBbPrefix(text);
    const resolved = await scheduler.submit(port, agentId, { text: cleanText });
    return store.getDetail(resolved.agentId);
  });

  server.handle(updateQueueItemRpc, ({ agentId, itemId, text }) =>
    store.updateItemText(agentId, itemId, text),
  );

  server.handle(
    sendQueueItemNowRpc,
    async ({ agentId, itemId, activeTurnBehavior }, { paseo }) =>
      scheduler.sendItemNow(
        createPaseoAgentPort(paseo),
        agentId,
        itemId,
        activeTurnBehavior ?? "steer",
      ),
  );

  server.handle(removeQueueItemRpc, ({ agentId, itemId }) =>
    store.removeItem(agentId, itemId),
  );

  server.handle(moveQueueItemRpc, ({ agentId, itemId, direction }) =>
    store.moveItem(agentId, itemId, direction),
  );

  server.handle(setQueuePausedRpc, async ({ agentId, paused }, { paseo }) => {
    const detail = store.setPaused(agentId, paused);
    if (!paused) {
      await scheduler.drainNext(createPaseoAgentPort(paseo), agentId);
      return store.getDetail(agentId);
    }
    return detail;
  });

  server.handle(clearQueueRpc, ({ agentId }) => store.clear(agentId));

  server.on("agent.turn_started", ({ agent }) => {
    scheduler.onTurnStarted(agent.id);
  });

  server.on("agent.turn_ended", async ({ agent, outcome }, { paseo }) => {
    await scheduler.onTurnEnded(createPaseoAgentPort(paseo), agent.id, outcome);
  });

  server.on("agent.permission_resolved", async ({ agent }, { paseo }) => {
    await scheduler.reconcileIdle(createPaseoAgentPort(paseo), agent.id);
  });

  server.on("agent.archived", ({ agent }) => {
    store.purgeAgent(agent.id);
  });

  return () => {
    scheduler.dispose();
  };
}
