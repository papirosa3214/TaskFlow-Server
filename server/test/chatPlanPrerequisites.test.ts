import { expect, it } from "vitest";
import { acceptedOutcome, chatPlanViewOf, type ChatWorkPlan, type ChatBlockType } from "../src/lib/subtaskWorkPlan.js";

function plan(blockType: ChatBlockType, submitted: boolean): ChatWorkPlan {
  return {
    chat_id: "prerequisite-chat", role_id: "role", revision: 3,
    status: "active", stop_reason: null, stopped_at: null,
    source_message_id: null, updated_at: "2026-12-10T00:00:00Z",
    items: [{ id: "prepare", title: "Предпосылка", state: "in_progress" }, { id: "resume", title: "Отложенный", state: "pending" }],
    outcomes: {
      ...(submitted ? { prepare: { state: "done" as const, result: "Готово", block_type: null, reason: null, submitted_at: "now", submission_id: "s1", session_generation: null, plan_revision: 3, stale: false } } : {}),
      resume: { state: "blocked", result: null, block_type: blockType, reason: "Исходная блокировка", submitted_at: "before", submission_id: "s0", session_generation: null, plan_revision: 1, stale: false,
        prerequisites: [{ item_id: "prepare", reason: "Нужно сначала подготовить", revision: 2 }] },
    },
  } as ChatWorkPlan;
}

it("returns a dependency-blocked item to work only after its prerequisite is submitted", () => {
  const pending = plan("dependency", false);
  expect(acceptedOutcome(pending, "resume")?.state).toBe("blocked");
  const ready = plan("dependency", true);
  expect(chatPlanViewOf(ready).current_item_id).toBe("resume");
  expect(chatPlanViewOf(ready).items.find(i => i.id === "resume")?.state).toBe("in_progress");
  expect(ready.outcomes.resume.state).toBe("blocked"); // historical outcome retained
});

it.each(["needs_input", "capability", "transient"] as const)("does not discharge external %s blocks", blockType => {
  const saved = plan(blockType, true);
  expect(chatPlanViewOf(saved).items.find(i => i.id === "resume")?.state).toBe("blocked");
  expect(saved.outcomes.resume.reason).toBe("Исходная блокировка");
});

it("does not accept stale prerequisite submissions", () => {
  const saved = plan("dependency", true);
  saved.outcomes.prepare.stale = true;
  expect(acceptedOutcome(saved, "resume")?.state).toBe("blocked");
});
