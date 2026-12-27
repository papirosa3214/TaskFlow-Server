import { createHash } from "node:crypto";
import { list, object, T3Error, T3Transport, type T3Host } from "./transport.js";

export type LaunchInput = {
  requestId: string;
  projectId: string;
  worktreePath?: string;
  title: string;
  providerInstanceId: string;
  model: string;
  text: string;
};

const shellPath = "/api/orchestration/shell";
const dispatch = "orchestration.dispatchCommand";
const approvalKinds = new Set(["command", "file-read", "file-change", "mcp-elicitation", "permission"]);

function threadPath(threadId: string) {
  if (threadId === "." || threadId === "..") throw new T3Error(400, "Invalid T3 thread ID");
  return `/api/orchestration/threads/${encodeURIComponent(threadId)}`;
}

function visibleItems(value: unknown) {
  return list(value).filter((entry) => {
    const record = object(entry);
    return object(record.item ?? record).type !== "reasoning";
  });
}

function visibleProjection(value: unknown) {
  const projection = object(value);
  return {
    ...projection,
    turnItems: visibleItems(projection.turnItems),
    visibleTurnItems: visibleItems(projection.visibleTurnItems),
  };
}

function visibleSnapshot(value: unknown) {
  const snapshot = object(value);
  return { ...snapshot, projection: visibleProjection(snapshot.projection) };
}

export class T3Adapter {
  private readonly transport: T3Transport;

  constructor(readonly host: T3Host) {
    this.transport = new T3Transport(host);
  }

  private key(kind: string, ...parts: string[]) {
    const key = createHash("sha256").update(JSON.stringify([this.host.id, kind, ...parts])).digest("hex");
    return `taskflow:${kind}:${key}`;
  }

  shell() {
    return this.transport.get(shellPath);
  }

  async providers(signal?: AbortSignal) {
    const config = object(await this.transport.call("server.getConfig", {}, signal));
    return list(config.providers).map((value) => {
      const provider = object(value);
      return {
        instanceId: provider.instanceId,
        driver: provider.driver,
        displayName: provider.displayName,
        enabled: provider.enabled,
        installed: provider.installed,
        status: provider.status,
        availability: provider.availability,
        models: list(provider.models).map((model) => {
          const { slug, name, isDefault } = object(model);
          return { slug, name, isDefault };
        }),
      };
    });
  }

  async snapshot(threadId: string) {
    return visibleSnapshot(await this.transport.get(`${threadPath(threadId)}/bounded`));
  }

  async history(threadId: string, cursor: string) {
    const page = object(await this.transport.get(
      `${threadPath(threadId)}/history?${new URLSearchParams({ cursor })}`,
    ));
    return { ...page, items: visibleItems(page.items) };
  }

  async launch(input: LaunchInput, signal?: AbortSignal) {
    const threadId = this.key("thread", input.requestId);
    const result = object(await this.transport.call("orchestration.launchThread", {
      commandId: this.key("launch", input.requestId),
      threadId,
      projectId: input.projectId,
      title: input.title,
      modelSelection: { instanceId: input.providerInstanceId, model: input.model },
      runtimeMode: "approval-required",
      interactionMode: "default",
      workspaceStrategy: input.worktreePath === undefined
        ? { type: "root" }
        : { type: "existing_worktree", worktreePath: input.worktreePath },
      initialMessage: { messageId: this.key("first-message", input.requestId), text: input.text, attachments: [] },
    }, signal));
    if (result.threadId !== threadId) throw new T3Error(502, "T3 returned an unexpected thread ID");
    return { ...result, hostId: this.host.id, projection: visibleProjection(result.projection) };
  }

  send(threadId: string, requestId: string, text: string, signal?: AbortSignal) {
    return this.transport.call(dispatch, {
      type: "message.dispatch",
      commandId: this.key("send", threadId, requestId),
      messageId: this.key("message", threadId, requestId),
      threadId, text, attachments: [],
      dispatchMode: { type: "queue_after_active" },
    }, signal);
  }

  stop(threadId: string, runId: string, signal?: AbortSignal) {
    return this.transport.call(dispatch, {
      type: "run.interrupt", commandId: this.key("stop", threadId, runId), threadId, runId,
    }, signal);
  }

  async respond(threadId: string, requestId: string, decision: "accept" | "decline" | "cancel", signal?: AbortSignal) {
    const snapshot = object(await this.transport.get(threadPath(threadId), signal));
    const request = list(object(snapshot.projection).runtimeRequests)
      .map(object)
      .find((entry) => entry.id === requestId);
    if (!request || request.status !== "pending" || typeof request.kind !== "string" ||
        !approvalKinds.has(request.kind) || object(request.responseCapability).type !== "live") {
      throw new T3Error(409, "T3 approval is no longer actionable");
    }
    return this.transport.call(dispatch, {
      type: "runtime-request.respond",
      commandId: this.key("approval", threadId, requestId), threadId, requestId, decision,
    }, signal);
  }

  async *events(threadId: string, afterSequence: number | undefined, signal: AbortSignal) {
    const stream = this.transport.stream("orchestration.subscribeThread", {
      threadId, afterSequence, acceptBoundedSnapshot: true, requestCompletionMarker: true,
    }, signal);
    let cursor = afterSequence ?? -1;
    for await (const response of stream) {
      const item = object(response);
      if (item.kind === "snapshot" && typeof item.snapshotSequence === "number") {
        cursor = item.snapshotSequence;
        yield visibleSnapshot(item);
      } else if (item.kind === "event" && typeof item.sequence === "number" && item.sequence > cursor) {
        cursor = item.sequence;
        const event = object(item.event);
        if (event.type === "turn-item.updated" && object(event.payload).type === "reasoning") {
          yield { kind: "cursor", sequence: cursor };
        } else {
          yield item;
        }
      } else if (item.kind === "synchronized") {
        yield item;
      }
    }
  }

  commandOutput(threadId: string, itemId: string, signal: AbortSignal) {
    return this.transport.stream("orchestration.subscribeCommandOutput", { threadId, itemId }, signal);
  }

  shellEvents(afterSequence: number | undefined, signal: AbortSignal) {
    return this.transport.stream("orchestration.subscribeShell", { afterSequence }, signal);
  }
}
