import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { VISOR_ALERT_SCHEMA, storeReview, getAlert, setAlertQuestion, setAlertStatus, decideAlert, openAlerts, listVisorJournal } from "../../src/runtime/visorStore.js";
import type { Review } from "../../src/lib/visorReview.js";

const review: Review = {
  summary: "Есть расхождение",
  findings: [{ severity: "warning", problem: "Заявлено без доказательства", requirement: "Проверить", requirement_id: "owner-1", evidence_ids: ["a1"], uncertainty: "Нет файла" }],
  rejected: [],
};
const input = { runId: "run-1", chatId: "chat-1", roleId: "role-1", taskId: "task-1", subtaskId: null, review };

describe("VISOR alert store", () => {
  beforeEach(() => {
    // The store uses the process DB; tests run in a fresh DB_PATH set by the command.
    expect(getAlert("missing")).toBeUndefined();
  });
  it("stores a review once, redacted, and opens it for delivery", () => {
    const first = storeReview(input);
    const duplicate = storeReview(input);
    expect(duplicate.id).toBe(first.id);
    expect(first.status).toBe("open");
    expect(first.review_json).toBe(JSON.stringify(review));
    expect(openAlerts().map(x => x.id)).toContain(first.id);
  });
  it("delivers only an open alert and records an owner decision once", () => {
    const alert = storeReview(input);
    setAlertQuestion(alert.id, "question-1");
    expect(getAlert(alert.id)?.status).toBe("delivered");
    expect(() => setAlertQuestion(alert.id, "question-2")).toThrow(/not open/);
    expect(decideAlert(alert.id, "skip").status).toBe("skipped");
    expect(() => decideAlert(alert.id, "stop")).toThrow(/already decided/);
    expect(getAlert(alert.id)?.decision).toBe("skip");
  });
  it("keeps model and delivery failures explicit", () => {
    const alert = storeReview(input);
    setAlertStatus(alert.id, "review_failed");
    expect(getAlert(alert.id)?.status).toBe("review_failed");
    setAlertStatus(alert.id, "delivery_failed");
    expect(getAlert(alert.id)?.status).toBe("delivery_failed");
  });

  it("журнал append-only: все проверки, повод, финал и решение владельца", () => {
    const base = { ...input, runId: "run-journal-1" };
    const first = storeReview({ ...base, reason: "tool_error", sequence: 1 });
    storeReview({ ...base, reason: "final", at_run_end: true, sequence: 4 });
    const rows = listVisorJournal().filter((row) => row.run_id === base.runId);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.reason)).toEqual(["tool_error", "final"]);
    expect(rows[1].at_run_end).toBe(1);
    expect(rows[0].sequence).toBe(1);
    expect(rows.every((row) => row.alert_id === first.id)).toBe(true);

    setAlertQuestion(first.id, "question-journal-1");
    decideAlert(first.id, "stop");
    const updated = listVisorJournal().filter((row) => row.run_id === base.runId);
    expect(updated.every((row) => row.question_id === "question-journal-1" && row.decision === "stop")).toBe(true);
    expect(listVisorJournal("2999-01-01")).toEqual([]);
  });
});