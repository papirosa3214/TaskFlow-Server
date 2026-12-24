import { describe, it, expect } from "vitest";
import { judgeDelegation, type DelegationEvidence } from "../src/runtime/delegationArbiter.js";
const evidence: DelegationEvidence = {
  plan: {id: "p", revision: 1, goal: "Исправить план", items: [{id: "i", title: "Защита", state: "in_progress"}]},
  itemId: "i", assignment: "Проверить предпосылки", messages: [{id: "owner1", author: "owner", text: "Передай проверку роли", replyTo: null}], preparation: {},
};
const decision = {scope: "within_plan", ownerIntent: "approved", approvalMessageIds: ["owner1"], purpose: "context_isolation", prepared: true, expandsAccess: false, confidence: 0.96};
const mock = (value: unknown) => (async () => new Response(JSON.stringify({done: true, message: {content: JSON.stringify(value)}}))) as typeof fetch;
describe("delegation local semantic arbiter", () => {
  it("accepts structured local advice with real owner evidence", async () => {
    expect(await judgeDelegation(evidence, mock(decision))).toEqual(decision);
  });
  it("rejects invented consent references", async () => {
    expect(await judgeDelegation(evidence, mock({...decision, approvalMessageIds: ["invented"]}))).toBeNull();
  });
  it("rejects approval without an owner reference", async () => {
    expect(await judgeDelegation(evidence, mock({...decision, approvalMessageIds: []}))).toBeNull();
  });
  it("fails closed on unavailable model without external fallback", async () => {
    let calls = 0;
    const request = (async (url: any) => { calls++; expect(url).toBe("http://127.0.0.1:11434/api/chat"); throw Error("offline"); }) as typeof fetch;
    expect(await judgeDelegation(evidence, request)).toBeNull(); expect(calls).toBe(1);
  });
  it("rejects incomplete or unexpected model output", async () => {
    expect(await judgeDelegation(evidence, mock({...decision, confidence: 2}))).toBeNull();
    expect(await judgeDelegation(evidence, mock({...decision, extra: "instructions"}))).toBeNull();
  });
});
