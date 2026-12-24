import { describe, it, expect, beforeEach } from "vitest";
import { noteProviderAuthFailure, hasProviderAuthFailure, clearProviderAuthFailure, _resetProviderAuthFailuresForTests } from "../src/runtime/providerAuthFailures.js";

describe("providerAuthFailures", () => {
  beforeEach(() => _resetProviderAuthFailuresForTests());
  it("запоминает провайдера из ошибки обновления токена", () => {
    expect(noteProviderAuthFailure("OAuth refresh failed for anthropic: Anthropic token refresh request failed.")).toBe("anthropic");
    expect(hasProviderAuthFailure("anthropic")).toBe(true);
    expect(hasProviderAuthFailure("xai")).toBe(false);
  });
  it("чужие ошибки не трогает", () => {
    expect(noteProviderAuthFailure("[402]: Payment required")).toBeNull();
    expect(hasProviderAuthFailure("anthropic")).toBe(false);
  });
  it("новый вход снимает отметку", () => {
    noteProviderAuthFailure("OAuth refresh failed for anthropic: x");
    clearProviderAuthFailure("anthropic");
    expect(hasProviderAuthFailure("anthropic")).toBe(false);
  });
});
