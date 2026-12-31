import { createHash } from "node:crypto";
import { list, object, T3Error, T3Transport, type T3Host } from "./transport.js";
import { actionableApprovals, approvalFingerprint, type T3Decision } from "./approvals.js";

export type LaunchInput = {
  requestId: string;
  projectId: string;
  worktreePath?: string;
  title: string;
  providerInstanceId: string;
  model: string;
  text: string;
};

/** Exact, owner-issued selection; no arbitrary runtime command or permission mode. */
export type ConfigureThreadInput = {
  requestId: string;
  expectedProviderInstanceId: string;
  expectedModel: string;
  providerInstanceId: string;
  model: string;
};

const configurableThreadStatuses = new Set(["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"]);
const terminalRunStatuses = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);
const unfinishedNodeStatuses = new Set(["pending", "running", "waiting"]);
const configuring = new Set<string>();

function selectedThread(projection: Record<string, unknown>, threadId: string) {
  const thread = object(projection.thread);
  const selection = object(thread.modelSelection);
  if (thread.id !== threadId || thread.archivedAt != null || thread.deletedAt != null) {
    throw new T3Error(409, "T3 thread is not available for configuration");
  }
  if (typeof selection.instanceId !== "string" || typeof selection.model !== "string" ||
      selection.instanceId !== thread.providerInstanceId || typeof thread.runtimeMode !== "string" ||
      typeof thread.interactionMode !== "string") throw new T3Error(502, "Invalid T3 thread selection");
  return { instanceId: selection.instanceId, model: selection.model,
    runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode };
}

const shellPath = "/api/orchestration/shell";
const dispatch = "orchestration.dispatchCommand";
const responding = new Set<string>();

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
  const projection = visibleProjection(snapshot.projection);
  const approvalFingerprints = Object.fromEntries(actionableApprovals(projection)
    .filter(approval => approval.decisions.length > 0)
    .map(approval => [String(approval.request.id), approvalFingerprint(approval)]));
  return { ...snapshot, projection, approvalFingerprints };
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

  shell(signal?: AbortSignal) {
    return this.transport.get(shellPath, signal);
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

  async snapshot(threadId: string, signal?: AbortSignal) {
    return visibleSnapshot(await this.transport.get(`${threadPath(threadId)}/bounded`, signal));
  }

  async history(threadId: string, cursor: string) {
    const page = object(await this.transport.get(
      `${threadPath(threadId)}/history?${new URLSearchParams({ cursor })}`,
    ));
    return { ...page, items: visibleItems(page.items) };
  }

  launchIdentity(requestId: string) {
    return {threadId:this.key("thread", requestId), userMessageId:this.key("first-message", requestId)};
  }

  /** Native T3 v0.1.16 project setting wins over its server default.
   * Never accept a permission mode from an agent or launch payload. */
  private async launchRuntimeMode(projectId: string, signal?: AbortSignal) {
    const config = object(await this.transport.call("server.getConfig", {}, signal));
    const settings = object(config.settings ?? {});
    const overrides = object(settings.projectSettingsOverrides ?? {});
    const project = object(overrides[projectId] ?? {});
    const mode = project.defaultRuntimeMode ?? settings.defaultRuntimeMode;
    if (typeof mode !== "string" || !["approval-required", "auto-accept-edits", "auto", "full-access"].includes(mode)) {
      throw new T3Error(503, "Native T3 permission mode is unavailable; check T3 settings");
    }
    return mode;
  }

  async launch(input: LaunchInput, signal?: AbortSignal, creationSource:"mobile"|"server"="mobile") {
    const {threadId,userMessageId} = this.launchIdentity(input.requestId);
    const runtimeMode = await this.launchRuntimeMode(input.projectId, signal);
    const result = object(await this.transport.call("orchestration.launchThread", {
      commandId: this.key("launch", input.requestId),
      creationSource, threadId,
      projectId: input.projectId,
      title: input.title,
      modelSelection: { instanceId: input.providerInstanceId, model: input.model },
      runtimeMode,
      interactionMode: "default",
      workspaceStrategy: input.worktreePath === undefined
        ? { type: "root" }
        : { type: "existing_worktree", worktreePath: input.worktreePath },
      initialMessage: { messageId: userMessageId, text: input.text, attachments: [] },
    }, signal));
    if (result.threadId !== threadId) throw new T3Error(502, "T3 returned an unexpected thread ID");
    return { ...result, hostId: this.host.id, projection: visibleProjection(result.projection) };
  }

  messageIdentity(threadId: string, requestId: string) {
    return {commandId:this.key("send", threadId, requestId), messageId:this.key("message", threadId, requestId)};
  }

  send(threadId: string, requestId: string, text: string, signal?: AbortSignal, creationSource:"mobile"|"server"="mobile") {
    return this.transport.call(dispatch, {
      type: "message.dispatch",
      createdBy: "user", creationSource,
      ...this.messageIdentity(threadId, requestId),
      threadId, text, attachments: [],
      dispatchMode: { type: "queue_after_active" },
    }, signal);
  }

  /** Keep T3 as the source of truth. This operation never launches a turn,
   * moves a workspace or touches the runtime/permission mode. */
  async configure(threadId: string, input: ConfigureThreadInput, signal?: AbortSignal) {
    const lock = JSON.stringify([this.host.id, threadId]);
    if (configuring.has(lock)) throw new T3Error(409, "T3 thread configuration in progress");
    configuring.add(lock);
    try {
      const target = { instanceId: input.providerInstanceId, model: input.model };
      const matches = (selection: { instanceId: string; model: string }) =>
        selection.instanceId === target.instanceId && selection.model === target.model;
      const finish = (snapshot: Awaited<ReturnType<T3Adapter["snapshot"]>>, status: "confirmed" | "unchanged") => {
        const selection = selectedThread(snapshot.projection, threadId);
        if (!matches(selection)) throw new T3Error(503, "T3 model change not confirmed; inspect the original thread");
        return { hostId: this.host.id, threadId, status, snapshotSequence: object(snapshot).snapshotSequence,
          modelSelection: { instanceId: selection.instanceId, model: selection.model },
          runtimeMode: selection.runtimeMode, interactionMode: selection.interactionMode };
      };
      const original = await this.snapshot(threadId, signal);
      const current = selectedThread(original.projection, threadId);
      // A retry after an applied command is a read of the actual selection,
      // not a second switch. The displayed expected selection guards stale UI.
      if (matches(current)) return finish(original, "unchanged");
      if (current.instanceId !== input.expectedProviderInstanceId || current.model !== input.expectedModel) {
        throw new T3Error(409, "T3 selection changed; refresh the thread");
      }
      const assertIdle = (projection: Record<string, unknown>) => {
        if (list(projection.runs).map(object).some(run => !terminalRunStatuses.has(String(run.status))) ||
            list(projection.runtimeRequests).map(object).some(request => request.status === "pending") ||
            [projection.nodes, projection.subagents].some(items => list(items).map(object).some(item => unfinishedNodeStatuses.has(String(item.status))))) {
          throw new T3Error(409, "T3 thread has unfinished work or a pending request");
        }
      };
      assertIdle(original.projection);
      const provider = (await this.providers(signal)).find(value => value.instanceId === target.instanceId);
      if (!provider || provider.enabled !== true || provider.installed !== true || provider.status === "error" ||
          provider.status === "disabled" || provider.availability === "unavailable" ||
          !provider.models.some(model => model.slug === target.model)) {
        throw new T3Error(409, "T3 provider or model is unavailable");
      }
      // The shell additionally reports background work that can outlive a
      // foreground run; re-read native state immediately before dispatch.
      const shell = object(await this.shell(signal));
      const summary = list(shell.threads).map(object).find(thread => thread.id === threadId);
      if (!summary || summary.archivedAt != null || summary.deletedAt != null ||
          !configurableThreadStatuses.has(String(summary.status)) || summary.activeRunId !== null ||
          summary.pendingRuntimeRequest !== null || summary.activityRunStatus != null ||
          summary.blockedOnThreadWait === true || Number(summary.runningSubagentCount ?? 0) > 0 ||
          list(summary.pendingBackgroundTasks ?? []).length > 0) {
        throw new T3Error(409, "T3 thread is not idle or its state cannot be verified");
      }
      const shellSelection = object(summary.modelSelection);
      if (summary.providerInstanceId !== current.instanceId || shellSelection.instanceId !== current.instanceId ||
          shellSelection.model !== current.model) throw new T3Error(409, "T3 selection changed; refresh the thread");
      try {
        // v0.1.16 uses these two exact commands. Native T3 serializes and checks
        // active runs and background detach safety even against desktop races.
        await this.transport.call(dispatch, {
          type: current.instanceId === target.instanceId ? "thread.model-selection.set" : "provider.switch",
          commandId: this.key("configure", threadId, input.requestId), threadId, modelSelection: target,
        }, signal);
      } catch (error) {
        if (!(error instanceof T3Error) || ![502, 503].includes(error.status) || signal?.aborted) throw error;
        // Lost acknowledgement: reconcile only by reading, never resend blindly.
        try { return finish(await this.snapshot(threadId, signal), "confirmed"); }
        catch { throw error; }
      }
      return finish(await this.snapshot(threadId, signal), "confirmed");
    } finally { configuring.delete(lock); }
  }

  stop(threadId: string, runId: string, signal?: AbortSignal) {
    return this.transport.call(dispatch, {
      type: "run.interrupt", commandId: this.key("stop", threadId, runId), threadId, runId,
    }, signal);
  }

  async respond(threadId: string, requestId: string, decision: T3Decision, signal?: AbortSignal, expectedFingerprint?: string) {
    const key = JSON.stringify([this.host.id, threadId, requestId]);
    if (responding.has(key)) throw new T3Error(409, "T3 approval response in progress");
    responding.add(key);
    try {
      const snapshot = object(await this.transport.get(threadPath(threadId), signal));
      const approval = actionableApprovals(snapshot.projection).find(value => value.request.id === requestId);
      if (!approval || (expectedFingerprint !== undefined && approvalFingerprint(approval) !== expectedFingerprint)) {
        throw new T3Error(409, "T3 approval is no longer actionable or changed");
      }
      if (!approval.decisions.includes(decision)) throw new T3Error(409, "T3 decision is not offered");
      return await this.transport.call(dispatch, {
        type: "runtime-request.respond",
        commandId: this.key("approval", threadId, requestId), threadId, requestId, decision,
      }, signal);
    } finally { responding.delete(key); }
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
