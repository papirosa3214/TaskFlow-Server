import { createHash } from "node:crypto";

type RecordValue = Record<string, unknown>;
export type T3Decision = "accept" | "decline" | "cancel";
const kinds = new Set(["command", "file-read", "file-change", "mcp-elicitation", "permission"]);
const allowedDecisions = new Set<T3Decision>(["accept", "decline", "cancel"]);
export function record(value: unknown): RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}
export function records(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(record) : [];
}

export type T3Approval = {
  request: RecordValue;
  item: RecordValue | null;
  decisions: T3Decision[];
};
// T3 v0.1.16 contracts: RuntimeRequest contains routing/status; the matching
// approval_request turn item owns the operation and provider-supplied options.
export function actionableApprovals(projection: unknown): T3Approval[] {
  const p = record(projection);
  const items = records(p.turnItems);
  return records(p.runtimeRequests).flatMap(request => {
    if (typeof request.id !== "string" || typeof request.nodeId !== "string" || request.status !== "pending" ||
        typeof request.kind !== "string" || !kinds.has(request.kind) ||
        record(request.responseCapability).type !== "live") return [];
    const matching = items.filter(item => item.type === "approval_request" &&
      typeof item.id === "string" && item.requestId === request.id && item.requestKind === request.kind && item.nodeId === request.nodeId);
    const item = matching.length === 1 ? matching[0] : null;
    // v0.1.16 apps/web/src/components/chat/ComposerPendingApprovalActions.tsx
    // DEFAULT_APPROVAL_OPTIONS: cancel, decline, acceptForSession, accept.
    // Keep only single-request choices (no expansion of authority).
    const choices = item === null ? [] : item.options === undefined
      ? ["accept", "decline", "cancel"] : records(item.options).map(option => option.decision);
    const decisions = [...new Set(choices.filter((choice): choice is T3Decision =>
      typeof choice === "string" && allowedDecisions.has(choice as T3Decision) && (choice!=="accept" || !!(item?.prompt||item?.pushHooks))))];
    return [{ request, item, decisions }];
  });
}
export function approvalFingerprint(approval: T3Approval): string {
  const {request, item, decisions} = approval;
  return createHash("sha256").update(JSON.stringify([
    request.id, request.kind, request.nodeId, request.providerTurnId,
    record(request.responseCapability).providerSessionId,
    item?.id, item?.title, item?.prompt, item?.reason, item?.appName, item?.pushHooks,
    item?.fullAccessOverride, item?.options, decisions,
  ])).digest("hex");
}
// A native request may already be visible as a TaskFlow owner question.
// This only records the projection, not the underlying approval or its state.
const projected = new Map<string, string>();
const key = (hostId: string, threadId: string, requestId: string) => JSON.stringify([hostId, threadId, requestId]);
export function projectT3Approval(hostId: string, threadId: string, requestId: string, questionId: string): (() => void) | null {
  const id = key(hostId, threadId, requestId);
  if (projected.has(id)) return null;
  projected.set(id, questionId);
  return () => { if (projected.get(id) === questionId) projected.delete(id); };
}
export function t3ApprovalProjected(hostId: string, threadId: string, requestId: string) {
  return projected.has(key(hostId, threadId, requestId));
}
