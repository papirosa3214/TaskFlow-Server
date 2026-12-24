import type { Flow } from "./chatWorkflow.js";
import type { ChatRoute } from "../lib/jevAssist.js";
import { originalRequestOfClarification } from "../lib/chatGeoClarification.js";
import { roleUserId } from "../roleRouting.js";
import db from "../db.js";
import { chatPlanView } from "../lib/subtaskWorkPlan.js";

type Schedule = {
  flow?: Flow;
  targets?: { item: string; path: string }[];
  items?: string[];
  calls?: { item: string; room: string }[];
  operations?: { item: string; line: string }[];
};

export function chatCycleStore(chat: string, role: string, message?: string) {
  function load() {
    const view = chatPlanView(chat, role);
    const item = view?.current_item_id ?? "";
    const row = view
      ? (db
          .prepare("SELECT cycle_json FROM chat_work_plans WHERE chat_id=? AND role_id=?")
          .get(view.chat_id, role) as { cycle_json: string } | undefined)
      : undefined;
    const schedule: Schedule = JSON.parse(row?.cycle_json ?? "{}");
    return { view, item, schedule };
  }
  function update(change: (schedule: Schedule, item: string) => void) {
    db.transaction(() => {
      const { view, item, schedule } = load();
      if (!view || !item) return;
      change(schedule, item);
      db.prepare("UPDATE chat_work_plans SET cycle_json=? WHERE chat_id=? AND role_id=?").run(
        JSON.stringify(schedule),
        view.chat_id,
        role,
      );
    })();
  }
  return {
    intake(message: string, route?: ChatRoute) {
      if (route)
        db.prepare(
          "INSERT OR IGNORE INTO chat_work_intake(chat_id,role_id,message_id,route) VALUES(?,?,?,?)",
        ).run(chat, role, message, route);
      return (
        db
          .prepare("SELECT route FROM chat_work_intake WHERE chat_id=? AND role_id=? AND message_id=?")
          .get(chat, role, message) as { route: ChatRoute } | undefined
      )?.route;
    },
    cursor() {
      return (db.prepare("SELECT COALESCE(MAX(rowid),0) AS n FROM chats").get() as { n: number }).n;
    },
    recover(job: { role: string; cursor?: number }, question: string) {
      if (job.cursor === undefined) return;
      return (
        db
          .prepare(
            `SELECT c.id FROM chats c JOIN chat_messages m ON m.chat_id=c.id
         WHERE c.rowid>? AND c.branch_of_chat_id=? AND c.call_role_id=? AND m.from_user_id=? AND m.text=?
         ORDER BY c.rowid LIMIT 1`,
          )
          .get(job.cursor, chat, roleUserId(job.role), role, question) as { id: string } | undefined
      )?.id;
    },
    room(id: string) {
      return (
        (db.prepare("SELECT call_state FROM chats WHERE id=?").get(id) as { call_state: string } | undefined)
          ?.call_state ?? "missing"
      );
    },
    snapshot() {
      const { view, item, schedule } = load();
      const items = view?.items ?? [];
      const source =
        view &&
        (db
          .prepare("SELECT source_message_id FROM chat_work_plans WHERE chat_id=? AND role_id=?")
          .get(view.chat_id, role) as { source_message_id: string | null } | undefined);
      const messages = source?.source_message_id
        ? (db
            .prepare(
              `SELECT m.text,m.id,m.from_user_id,m.chat_id FROM chat_messages m JOIN users u ON m.from_user_id=u.id
        WHERE m.chat_id=(SELECT chat_id FROM chat_messages WHERE id=?) AND u.role='owner'
        AND m.rowid >= (SELECT rowid FROM chat_messages WHERE id=?) ORDER BY m.rowid LIMIT 20`,
            )
            .all(source.source_message_id, source.source_message_id) as {
            text: string;
            id: string;
            chat_id: string;
            from_user_id: string;
          }[])
        : [];
      const first = messages[0];
      const original =
        first && originalRequestOfClarification(first.chat_id, role, first.from_user_id, first.id);
      const state = this.state();
      return {
        ...state,
        item,
        items,
        done: items.filter((i) => i.state === "done").map((i) => i.id),
        request: [original, ...messages.map((m) => m.text)].filter(Boolean).join("\n").slice(0, 8000),
        sourceId: source?.source_message_id ?? null,
        flow: schedule.flow ?? {},
      };
    },
    save(revision: number, flow: Flow) {
      db.transaction(() => {
        const { view, item, schedule } = load();
        if (!view || !item || view.revision !== revision) throw Error("План изменён или остановлен");
        schedule.flow = flow;
        db.prepare(
          "UPDATE chat_work_plans SET cycle_json=? WHERE chat_id=? AND role_id=? AND revision=?",
        ).run(JSON.stringify(schedule), view.chat_id, role, revision);
      })();
    },
    schedule(items: string[]) {
      update((schedule) => {
        schedule.items = items;
      });
    },
    target(id: string, path: string) {
      update((schedule, item) => {
        if (item === id && !schedule.targets?.some((t) => t.item === item && t.path === path))
          (schedule.targets ??= []).push({ item, path });
      });
    },
    started(id: string, room: string) {
      update((schedule, item) => {
        if (item === id) (schedule.calls ??= []).push({ item, room });
      });
    },
    operation(id: string, line: string) {
      update((schedule, item) => {
        if (item !== id) return;
        const list = (schedule.operations ??= []).filter((o) => o.item === item);
        if (list[list.length - 1]?.line !== line) list.push({ item, line });
        schedule.operations = [...schedule.operations.filter((o) => o.item !== item), ...list.slice(-24)];
      });
    },
    clearOperations(id: string) {
      update((schedule) => {
        schedule.operations = (schedule.operations ?? []).filter((o) => o.item !== id);
      });
    },
    state() {
      const { view, item, schedule } = load();
      const source =
        view &&
        (db
          .prepare("SELECT source_message_id FROM chat_work_plans WHERE chat_id=? AND role_id=?")
          .get(view.chat_id, role) as { source_message_id: string | null } | undefined);
      const sameRequest = !!message && source?.source_message_id === message;
      const receipt = schedule.flow?.review;
      const jobs = schedule.flow?.jobs?.filter((j) => j.item === item) ?? [];
      const plannedCalls = view && source?.source_message_id
        ? (db.prepare(
            `SELECT c.id FROM chats c WHERE c.branch_of_chat_id=? AND c.call_role_id IS NOT NULL
             AND c.created_at >= COALESCE((SELECT created_at FROM chat_messages WHERE id=?), c.created_at)`
          ).all(chat, source.source_message_id) as { id: string }[]).map((r) => r.id)
        : [];
      const rooms = [...new Set([
        ...(schedule.calls?.filter((c) => c.item === item).map((c) => c.room) ?? []),
        ...jobs.flatMap((j) => (j.room ? [j.room] : [])),
        ...plannedCalls,
      ])];
      const states = rooms.length
        ? (db
            .prepare("SELECT id,call_state FROM chats WHERE id IN (SELECT value FROM json_each(?))")
            .all(JSON.stringify(rooms)) as { id: string; call_state: string }[])
        : [];
      const pending = states.some((r) => r.call_state === "open");
      const delegate =
        !!schedule.items?.includes(item) && !pending && !states.some((r) => r.call_state === "finished");
      const waiting = !!db
        .prepare("SELECT 1 FROM chat_questions WHERE chat_id=? AND role_id=? AND status='open' LIMIT 1")
        .get(chat, role);
      return {
        item,
        revision: view?.revision ?? 0,
        waiting,
        pending,
        check:
          schedule.flow?.review?.item === item && schedule.flow.review.revision === view?.revision
            ? schedule.flow.review
            : undefined,
        phase: schedule.flow?.phase,
        stopped: sameRequest && !!view?.stop_reason,
        finished: sameRequest && view?.status === "finished" && !view.stop_reason,
        approved:
          !!view &&
          view.status === "finished" &&
          !view.stop_reason,
        blockReason: view?.items.find(i=>i.id===item && i.state==="blocked")
          ? (receipt?.verdict === "BLOCKED" && receipt.item===item && receipt.revision+1===view.revision
            ? receipt.reason : view.items.find(i=>i.id===item)?.block_reason)
          : undefined,
        delegate,
        targets: [
          ...(schedule.targets?.filter((t) => t.item === item).map((t) => t.path) ?? []),
          ...states.filter((r) => r.call_state === "finished").map((r) => "chat:" + r.id),
        ],
        operations: schedule.operations?.filter((o) => o.item === item).map((o) => o.line) ?? [],
        blocked: view?.items.find((i) => i.id === item)?.state === "blocked",
      };
    },
  };
}
