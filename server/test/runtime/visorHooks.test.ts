import { describe, it, expect, vi } from "vitest";
import { VisorRun } from "../../src/lib/visorReview.js";
import { startVisorHook, visorDecisionFromSelected } from "../../src/runtime/visorHooks.js";

import { hasVisorRun, stopAllVisor } from "../../src/runtime/taskflowVisor.js";

describe("visor hooks", () => {
  it.each(["chat", "task"] as const)("keeps observation disconnected in production for %s", (mode) => {
    vi.stubEnv("VITEST", "");
    const runId = `disconnected-${mode}`;
    try {
      const hook = startVisorHook({ runId, chatId: "chat-off", roleId: "secretary", prompt: "Проверь файл", mode });
      expect(hasVisorRun(runId)).toBe(false);
      hook.observe({ type: "taskflow_run_identity", runId });
      hook.finish();
      hook.stop();
      expect(hasVisorRun(runId)).toBe(false);
    } finally {
      stopAllVisor();
      vi.unstubAllEnvs();
    }
  });
  it("maps the owner's question options to Visor decisions", () => {
    expect(visorDecisionFromSelected(["Пропустить"])).toBe("skip");
    expect(visorDecisionFromSelected(["Остановиться и разобрать"])).toBe("stop");
    expect(visorDecisionFromSelected(["skip"])).toBe("skip");
    expect(visorDecisionFromSelected(["Другое"])).toBeNull();
  });

  it("treats the run-end event as a final review with at_run_end", () => {
    const run = new VisorRun({
      runId: "run-hooks-1",
      chatId: "chat-hooks-1",
      roleId: "role-builder",
      taskId: null,
      subtaskId: null,
    });
    expect(run.reason()).toBeNull();
    run.observe({ type: "visor_final" });
    expect(run.reason()).toBe("final");
    expect(run.snapshot("final", []).at_run_end).toBe(true);
  });
});
