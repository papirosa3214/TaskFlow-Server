// Контекст роли на карточке — ровно карточка (решение владельца 19.11.2026).
//
// Раньше карточный ход собирался из семи кусков, к карточке не относящихся:
// база знаний (три урока), память роли с политикой памяти, снимок проекта с
// чужими карточками, снимок попытки, «Переписка до 100 слов», «поищи в
// документации» и карта всей команды. Вместе с 56 схемами инструментов это
// давало ~34 тыс. токенов на старте, при жёстком потолке 16 000.
//
// Здесь один текст, собранный по порядку владельца:
//   1) карточка: название, описание (без обрезки 700), проект, приоритет, срок,
//      состояние;
//   2) весь план совместной работы: этапы по порядку, «ты здесь», кто до/после,
//      инструкция своего этапа;
//   3) подзадачи;
//   4) итоги выполненных этапов по порядку с документами и заметками;
//   5) комментарии карточки по времени (с адресатом и ответом);
//   6) служебный минимум: как сдать шаг, вопрос владельцу, время одной строкой,
//      рабочая папка одной строкой только у роли, которая пишет код.
import db from "../db.js";
import { roleTitle } from "../roleRouting.js";
import { clockLine } from "../lib/clockLine.js";

/** Роли, которые работают в папке проекта: им нужен путь рабочей папки. */
const CODE_ROLES = new Set(["builder", "infra_engineer", "architect", "qa", "critic_verifier", "researcher", "designer"]);
/** Потолок текста карточки: остаток бюджета 16 000 токенов уходит на него. */
export const CARD_CONTEXT_CHAR_BUDGET = 7000;
const RESULT_LIMIT = 1200;
const COMMENT_LIMIT = 400;
const MAX_COMMENTS = 12;

export type CardPlanNode = {
  slotKey: string;
  label: string;
  role: string;
  expected: string;
  state: string;
  mine: boolean;
  instruction?: string | null;
  result?: string | null;
  documents?: string[];
};
export type CardSubtask = { title: string; done: boolean; state: string | null };
export type CardComment = { author: string; addressee?: string | null; replyTo?: string | null; createdAt: string; text: string };
export type CardData = {
  task: {
    id: string;
    title: string;
    description: string | null;
    expectedResult: string | null;
    project: string | null;
    priority: number;
    due: string | null;
    status: string | null;
    agentState: string | null;
  };
  plan: { nodes: CardPlanNode[]; before: string[]; after: string[] } | null;
  subtasks: CardSubtask[];
  comments: CardComment[];
  now: string;
  cwd?: string | null;
};

const cut = (text: string, limit: number): string => (text.length > limit ? text.slice(0, limit).trimEnd() + " …" : text);
const PRIORITIES: Record<number, string> = { 0: "обычный", 1: "низкий", 2: "средний", 3: "высокий", 4: "срочный" };
const STATES: Record<string, string> = {
  in_progress: "в работе",
  running: "в работе",
  waiting_owner: "ждёт ответа владельца",
  blocked: "остановлен",
  failed: "сбой",
};

function planHead(node: CardPlanNode, index: number): string {
  const mine = node.mine ? " ← ТЫ ЗДЕСЬ" : "";
  const who = node.label === roleTitle(node.role) ? "" : ` (${roleTitle(node.role)})`;
  return `${index + 1}. ${node.label}${who}: ${node.expected || "итог не описан"} — ${node.state}${mine}`;
}

/** Текст карточки по шести разделам. Обрезка — с конца: карточка и план
 *  остаются всегда, теряются только длинные итоги и старые комментарии. */
export function renderCardContext(data: CardData): string {
  const { task } = data;
  const head = [
    `## Карточка ${task.id}`,
    `Название: ${task.title}`,
    [
      `Проект: ${task.project || "без проекта"}`,
      `Приоритет: ${PRIORITIES[task.priority] ?? String(task.priority)}`,
      `Срок: ${task.due || "не задан"}`,
      `Состояние: ${task.status || "активна"}${task.agentState ? " / " + (STATES[task.agentState] ?? task.agentState) : ""}`,
    ].join(" · "),
    "Описание (контекст):",
    (task.description || "").trim() || "(пустое)",
    "Желаемый результат:",
    (task.expectedResult || "").trim() || "(не задан)",
  ].join("\n");

  const planLines: string[] = [];
  if (data.plan && data.plan.nodes.length) {
    planLines.push(`## План совместной работы, этапов ${data.plan.nodes.length}`);
    data.plan.nodes.forEach((node, index) => planLines.push(planHead(node, index)));
    const me = data.plan.nodes.find((node) => node.mine);
    if (me) {
      if (data.plan.before.length) planLines.push(`До тебя: ${data.plan.before.join(", ")}.`);
      planLines.push(data.plan.after.length ? `После тебя: ${data.plan.after.join(", ")}.` : "После тебя этапов нет.");
      planLines.push(`Твой этап: ${me.label}. Готов, когда: ${me.expected || "итог не описан — уточни у владельца"}.`);
      if (me.instruction) planLines.push(`Инструкция этапа: ${me.instruction}`);
    }
  }

  const subLines: string[] = [];
  if (data.subtasks.length) {
    subLines.push(`## Подзадачи, ${data.subtasks.length}`);
    for (const item of data.subtasks) {
      const state = item.done ? "сделана" : STATES[item.state ?? ""] ?? "не начата";
      subLines.push(`- ${item.title} — ${state}`);
    }
  }

  const resultLines: string[] = [];
  const done = (data.plan?.nodes ?? []).filter((node) => node.result);
  if (done.length) {
    resultLines.push("## Итоги выполненных этапов");
    done.forEach((node) => {
      resultLines.push(`### ${node.label}`);
      resultLines.push(cut(node.result!.trim(), RESULT_LIMIT));
      if (node.documents?.length) resultLines.push(`Документы: ${node.documents.join("; ")}`);
    });
  }

  const commentLines: string[] = [];
  if (data.comments.length) {
    const shown = data.comments.slice(-MAX_COMMENTS);
    commentLines.push(`## Комментарии карточки, ${data.comments.length}`);
    if (shown.length < data.comments.length) commentLines.push(`(показаны последние ${shown.length})`);
    for (const item of shown) {
      const to = item.addressee ? ` → ${item.addressee}` : "";
      const reply = item.replyTo ? ` (ответ на ${item.replyTo})` : "";
      commentLines.push(`- [${item.createdAt}] ${item.author}${to}${reply}: ${cut(item.text.trim(), COMMENT_LIMIT)}`);
    }
  }

  const service = [
    "## Как работать по карточке",
    "- Сдача шага: taskflow_step action=subtask_done (итог и документы — в полях действия). Без confirmed=true сдача не принята.",
    "- Комментарий по делу: taskflow_step action=comment (addressee — роль из плана, reply_to_id — на комментарий).",
    "- Вопрос владельцу, без которого работа стоит: taskflow_ask_owner.",
    `Сейчас: ${data.now}`,
    ...(data.cwd ? [`Рабочая папка: ${data.cwd}`] : []),
  ].join("\n");

  const required = [head, planLines.join("\n"), subLines.join("\n")].filter(Boolean);
  const optional = [...resultLines, ...commentLines];
  let total = required.join("\n\n").length + service.length + 2;
  const kept: string[] = [];
  let dropped = 0;
  for (const block of optional) {
    if (total + block.length + 1 > CARD_CONTEXT_CHAR_BUDGET) { dropped += 1; continue; }
    kept.push(block);
    total += block.length + 1;
  }
  const droppedNote = dropped ? `## Сокращено\nЕщё ${dropped} блок(ов) итогов и комментариев не поместились в потолок: спроси нужное или открой документы карточки.` : "";
  return [...required, ...kept, service, droppedNote].filter(Boolean).join("\n\n");
}

type TaskRow = { id: string; title: string; description: string | null; expected_result: string | null; project: string | null; priority: number; due: string | null; status: string | null; agent_state: string | null };
type NodeRow = { slot_key: string; role_key: string; expected_result: string; instructions: string | null; subtask_id: string | null; done: number | null; agent_state: string | null; result: string | null; title: string | null };

/** Данные карточки из базы: одна выборка на раздел, без снимков и поиска в БЗ. */
export function cardDataFor(taskId: string, role: string, subtaskId?: string | null, options: { cwd?: string | null } = {}): CardData | null {
  const task = db
    .prepare(
      `SELECT t.id, t.title, t.description, t.expected_result, t.priority, t.due_date due, t.status, t.agent_state,
              (SELECT name FROM projects p WHERE p.id = t.project_id) project
         FROM tasks t WHERE t.id = ?`,
    )
    .get(taskId) as TaskRow | undefined;
  if (!task) return null;

  const plan = db
    .prepare("SELECT id FROM task_collaboration_plans WHERE task_id = ? AND status = 'approved' ORDER BY revision DESC LIMIT 1")
    .get(taskId) as { id: string } | undefined;
  let planBlock: CardData["plan"] = null;
  if (plan) {
    const rows = db
      .prepare(
        `SELECT n.slot_key, n.role_key, n.expected_result, n.instructions, n.skipped_at,
                s.id subtask_id, s.done, s.agent_state, s.result, s.title, s.position
           FROM task_collaboration_plan_nodes n
      LEFT JOIN subtasks s ON s.collaboration_plan_id = n.plan_id AND s.plan_node_key = n.slot_key
          WHERE n.plan_id = ? AND n.skipped_at IS NULL
       ORDER BY s.position, n.rowid`,
      )
      .all(plan.id) as Array<NodeRow & { skipped_at: string | null; position?: number }>;
    const edges = db
      .prepare("SELECT from_slot_key, to_slot_key FROM task_collaboration_plan_edges WHERE plan_id = ?")
      .all(plan.id) as Array<{ from_slot_key: string; to_slot_key: string }>;
    const nodes: CardPlanNode[] = rows.map((row) => ({
      slotKey: row.slot_key,
      label: (row.title ?? "").trim() || roleTitle(row.role_key),
      role: row.role_key,
      expected: row.expected_result ?? "",
      state: row.done ? "сдан" : STATES[row.agent_state ?? ""] ?? "ещё не начат",
      mine: Boolean(subtaskId && row.subtask_id === subtaskId),
      instruction: row.instructions,
      result: row.result,
      documents: row.subtask_id ? documentsOf(row.subtask_id) : [],
    }));
    if (nodes.length) {
      const mine = nodes.find((node) => node.mine);
      const before: string[] = [];
      const after: string[] = [];
      if (mine) {
        const walk = (start: string, pick: (edge: { from_slot_key: string; to_slot_key: string }) => string | null) => {
          const seen = new Set<string>();
          const queue = [start];
          while (queue.length) {
            const slot = queue.pop()!;
            for (const edge of edges) {
              const next = pick(edge);
              if (!next || seen.has(next)) continue;
              seen.add(next);
              queue.push(next);
            }
          }
          return seen;
        };
        const names = (slots: Set<string>) =>
          nodes.filter((node) => slots.has(node.slotKey)).map((node) => `${node.label} (${node.state})`);
        before.push(...names(walk(mine.slotKey, (edge) => (edge.to_slot_key === mine.slotKey ? edge.from_slot_key : null))));
        after.push(...names(walk(mine.slotKey, (edge) => (edge.from_slot_key === mine.slotKey ? edge.to_slot_key : null))));
      }
      planBlock = { nodes, before, after };
    }
  }

  const subtasks = db
    .prepare("SELECT title, done, agent_state FROM subtasks WHERE task_id = ? AND collaboration_plan_id IS NULL ORDER BY position, rowid")
    .all(taskId) as Array<{ title: string; done: number; agent_state: string | null }>;

  const comments = db
    .prepare(
      `SELECT COALESCE(u.name, c.user_id) author, COALESCE(a.name, c.addressee_id) addressee,
              c.reply_to_id replyTo, c.created_at createdAt, c.text
         FROM comments c
    LEFT JOIN users u ON u.id = c.user_id
    LEFT JOIN users a ON a.id = c.addressee_id
        WHERE c.task_id = ?
     ORDER BY c.created_at, c.rowid`,
    )
    .all(taskId) as CardComment[];

  return {
    task: {
      id: task.id,
      title: task.title,
      description: task.description,
      expectedResult: task.expected_result,
      project: task.project,
      priority: Number(task.priority ?? 0),
      due: task.due,
      status: task.status,
      agentState: task.agent_state,
    },
    plan: planBlock,
    subtasks: subtasks.map((row) => ({ title: row.title, done: row.done === 1, state: row.agent_state })),
    comments,
    now: clockLine(),
    cwd: CODE_ROLES.has(role) ? options.cwd ?? null : null,
  };
}

/** Документы и заметки этапа: чем итог подтверждён, по последним версиям. */
function documentsOf(subtaskId: string): string[] {
  try {
    const rows = db
      .prepare("SELECT note_id, summary, evidence_json FROM subtask_artifact_versions WHERE subtask_id = ? ORDER BY version_no DESC LIMIT 3")
      .all(subtaskId) as Array<{ note_id: string | null; summary: string; evidence_json: string }>;
    const out: string[] = [];
    for (const row of rows) {
      if (row.note_id) out.push(`заметка ${row.note_id}: ${cut(row.summary ?? "", 160)}`);
      try {
        const evidence = JSON.parse(row.evidence_json ?? "[]") as Array<Record<string, unknown> | string>;
        for (const item of evidence.slice(0, 2)) {
          const text = typeof item === "string" ? item : String(item?.path ?? item?.url ?? item?.file ?? "");
          if (text) out.push(`подтверждение ${cut(text, 160)}`);
        }
      } catch { /* битое подтверждение не показываем */ }
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}
