import { legacyTaskWorkEnabled } from "./legacyTaskPolicy.js";
// Read-only projection of current requests, never a log of old notifications.
//
// «Входящие» — центр всего, что требует владельца (решение 19.11.2026):
// вопрос роли (kind `question`), заблокированная задача (kind `blocked`),
// системная тревога TaskFlow (kind `alert` — автослияние, очередь ролей,
// выкладка, доставка). Согласования плана остаются kind `approval`.
//
// Тревога — запись `system_alerts`, а не карточка: карточку на внутреннюю
// поломку сервер больше не заводит (lib/systemAlerts.ts). У тревоги ссылка на
// карточку есть только там, где открыта карточка старого образца.
import db from "../db.js";
import { isOwner, getTaskForRead } from "../access.js";
import { openIncidentTaskId } from "./incidents.js";
import { openAlerts } from "./systemAlerts.js";
import { questionAddressAlive, questionEnvelope, type QuestionRow } from "./chatQuestions.js";

export type OwnerInboxKind = "question" | "approval" | "decision" | "blocked" | "alert" | "thread";

export interface OwnerInboxTicket {
    id: string;
    kind: OwnerInboxKind;
    title: string;
    body: string;
    role: string | null;
    role_id: string | null;
    task_id: string | null;
    chat_id: string | null;
    context_title: string | null;
    project: string | null;
    created_at: string;
    question?: Record<string, unknown> | null;
    link?: string | null;
}
type Task = {
    id: string;
    title: string;
    project: string | null;
    created_at: string;
    updated_at: string;
    request_created_at: string;
    decision_created_at: string;
    agent_state: string | null;
    blocked_reason: string | null;
    needs_clarification: number;
    clarification_question: string | null;
    role: string | null;
    role_id: string | null;
};
// Причина блокировки для «Входящих». У реальных задач `tasks.blocked_reason`
// NULL: причину пишут шаги — исход шага (`step_outcome`), итог шага и
// комментарий роли. Владелец 19.11.2026: пункт «Работа остановлена» без
// причины бесполезен, поэтому берём первое непустое из журнала карточки и
// показываем суть в заголовке, а причину целиком — в тексте.
export const BLOCK_REASON_MAX = 300;
export const BLOCK_REASON_HEADLINE_MAX = 120;

/** Обрезка по границе слова: длинный текст роли читается как причина, а не
 *  как простыня в заголовке «Входящих». Многоточие входит в лимит. */
export function clipByWord(text: string, max: number): string {
    const flat = text.replace(/\s+/g, " ").trim();
    if (flat.length <= max) return flat;
    const cut = flat.slice(0, max - 1);
    const space = cut.lastIndexOf(" ");
    const head = (space > max * 0.5 ? cut.slice(0, space) : cut).replace(/[\s,;:.!?—–-]+$/, "");
    return head + "…";
}

/** Короткая суть причины: первая фраза, при нужде — по границе слова. */
export function blockReasonHeadline(reason: string): string {
    const flat = reason.replace(/\s+/g, " ").trim();
    const sentence = /^(.*?[.!?])(?:\s|$)/.exec(flat)?.[1] ?? flat;
    return clipByWord(sentence, BLOCK_REASON_HEADLINE_MAX);
}

/** Последний заблокированный исход шага карточки — его объяснение. */
function lastBlockedOutcomeMessage(taskId: string): string | null {
    const row = db
        .prepare(
            `SELECT to_value FROM task_events
              WHERE task_id = ? AND kind = 'step_outcome' AND json_valid(to_value)
                AND json_extract(to_value, '$.outcome') = 'blocked'
              ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(taskId) as { to_value: string } | undefined;
    if (!row) return null;
    try {
        const message = (JSON.parse(row.to_value) as { message?: unknown }).message;
        return typeof message === "string" && message.trim() ? message.trim() : null;
    } catch {
        return null;
    }
}

/** Итог последнего заблокированного шага, а если такого нет — последнего сданного. */
function lastStepResult(taskId: string): string | null {
    const blocked = db
        .prepare(
            `SELECT result FROM subtasks
              WHERE task_id = ? AND done = 0 AND agent_state = 'blocked'
                AND TRIM(COALESCE(result, '')) <> ''
              ORDER BY position DESC LIMIT 1`,
        )
        .get(taskId) as { result: string } | undefined;
    if (blocked) return blocked.result.trim();
    const done = db
        .prepare(
            `SELECT result FROM subtasks
              WHERE task_id = ? AND done = 1 AND TRIM(COALESCE(result, '')) <> ''
              ORDER BY position DESC LIMIT 1`,
        )
        .get(taskId) as { result: string } | undefined;
    return done ? done.result.trim() : null;
}

/** Последний комментарий роли (не владельца) — чем роль объяснила остановку. */
function lastRoleComment(taskId: string): string | null {
    const row = db
        .prepare(
            `SELECT c.text FROM comments c JOIN users u ON u.id = c.user_id
              WHERE c.task_id = ? AND u.role <> 'owner' AND TRIM(c.text) <> ''
              ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`,
        )
        .get(taskId) as { text: string } | undefined;
    return row ? row.text.trim() : null;
}

type BlockReasonSource = "field" | "outcome" | "step" | "comment" | "title"; // источник нужен только чтобы не дублировать комментарий

const sameText = (a: string, b: string): boolean => {
    const flat = (s: string) => s.replace(/\s+/g, " ").trim();
    const left = flat(a);
    const right = flat(b);
    return left === right || (right.length >= 40 && left.startsWith(right.slice(0, 40)));
};

/** Причина блокировки карточки и последнее слово роли рядом с ней. */
function blockReason(t: Task): { reason: string; guidance: string | null } {
    const comment = lastRoleComment(t.id);
    // Тем же комментарием причину не дублируем.
    const pick = (reason: string, source: BlockReasonSource) => ({
        reason,
        guidance: source !== "comment" && comment && !sameText(reason, comment) ? comment : null,
    });
    const own = t.blocked_reason?.trim();
    if (own) return pick(own, "field");
    const outcome = lastBlockedOutcomeMessage(t.id);
    if (outcome) return pick(outcome, "outcome");
    const step = lastStepResult(t.id);
    if (step) return pick(step, "step");
    if (comment) return pick(comment, "comment");
    return { reason: t.title, guidance: null };
}

export function ownerInbox(userId: string): OwnerInboxTicket[] {
    if (!isOwner(userId))
        return [];
    const tasks = db.prepare(`SELECT t.*,p.name AS project,
 COALESCE((SELECT j.updated_at FROM task_preparation_jobs j WHERE j.task_id=t.id AND j.status='needs_clarification' ORDER BY j.id DESC LIMIT 1),
 (SELECT e.created_at FROM task_events e WHERE e.task_id=t.id AND e.field='clarification_question' ORDER BY e.created_at DESC LIMIT 1),t.created_at) AS request_created_at,
 COALESCE(t.blocked_at,(SELECT e.created_at FROM task_events e WHERE e.task_id=t.id AND (e.kind='plan_rework_requires_owner' OR (e.field='agent_state' AND e.to_value='blocked')) ORDER BY e.created_at DESC LIMIT 1),t.created_at) AS decision_created_at,
 COALESCE((SELECT u.name FROM subtasks s JOIN users u ON u.id=s.agent_id WHERE s.task_id=t.id AND s.done=0 AND s.agent_state='blocked' ORDER BY s.position DESC LIMIT 1),u.name) AS role,
 COALESCE((SELECT s.agent_id FROM subtasks s WHERE s.task_id=t.id AND s.done=0 AND s.agent_state='blocked' ORDER BY s.position DESC LIMIT 1),t.assignee_id,
 (SELECT executor_id FROM attempts WHERE task_id=t.id ORDER BY started_at DESC LIMIT 1)) AS role_id
 FROM tasks t LEFT JOIN projects p ON p.id=t.project_id LEFT JOIN users u ON u.id=t.assignee_id
 WHERE t.status='active' AND t.archived_at IS NULL AND p.archived_at IS NULL`).all() as Task[];
    const byId = new Map(tasks.filter(t => getTaskForRead(t.id, userId)).map(t => [t.id, t]));
    const tickets: OwnerInboxTicket[] = [];
    const add = (t: Task, id: string, kind: OwnerInboxKind, title: string, body: string, created_at: string, role_id = t.role_id, role = t.role) => {
        tickets.push({ id, kind, title, body, created_at, role_id, role, task_id: t.id, chat_id: null, context_title: t.title, project: t.project });
    };
    // Системная тревога TaskFlow: что случилось и что делать лежат в самом
    // описании (его пишет сторож). Ссылка ведёт на карточку, которую
    // сохранил владелец, либо на старую служебную карточку.
    for (const alert of openAlerts()) {
        tickets.push({
            id: "alert:" + alert.id,
            kind: "alert",
            title: alert.title,
            body: alert.description,
            role: "TaskFlow",
            role_id: null,
            task_id: alert.linked_task_id ?? openIncidentTaskId(alert.key),
            chat_id: null,
            context_title: null,
            project: null,
            created_at: alert.created_at,
        });
    }
    // У владельца фильтров нет (владелец 29.11.2026): любой вопрос роли
    // виден ему без проверки членства в чате. Членство — ограничение для
    // ролей; владелец сам решает, что смотреть.
    const questions = db.prepare(`SELECT q.*,c.title AS chat_title,c.task_id,u.name AS role
 FROM chat_questions q LEFT JOIN chats c ON c.id=q.chat_id LEFT JOIN users u ON u.id=q.role_id LEFT JOIN projects cp ON cp.id=c.project_id
 WHERE cp.archived_at IS NULL AND q.status='open' AND (q.deadline_at IS NULL OR julianday(q.deadline_at)>julianday('now'))
 ORDER BY q.created_at DESC`).all() as (QuestionRow & {
        chat_title: string | null;
        task_id: string | null;
        role: string | null;
    })[];
    for (const q of questions) {
        const t = q.task_id ? byId.get(q.task_id) : null;
        if (q.task_id && !t)
            continue;
        // Адресат вопроса должен быть жив: закрытый или убранный чат,
        // удалённая либо архивная карточка означают, что ответить некуда и
        // вопрос не должен висеть в «Нужен ответ» (31.10.2026).
        // Вопрос без чата (из карточки, старый) — тоже вопрос: источник правды —
        // запись в таблице (владелец 13.11.2026). Ответ — /api/questions/:id/answer.
        if (q.chat_id && !questionAddressAlive(q.chat_id))
            continue;
        // Вопрос фабрики (chat_id пуст): карточка и контекст берутся из
        // factory_questions, чтобы владелец видел карточку во «Входящих».
        let questionTaskId = q.task_id;
        let questionContextTitle = t?.title ?? q.chat_title;
        let questionProject = t?.project ?? null;
        let questionRole = q.role;
        if (!questionTaskId) {
            const fq = db.prepare(`SELECT fq.task_id, COALESCE(t.title, ft.name, fr.template_slug) AS title, p.name AS project FROM factory_questions fq JOIN factory_runs fr ON fr.id = fq.run_id LEFT JOIN factory_templates ft ON ft.id = fr.template_id LEFT JOIN tasks t ON t.id = fq.task_id LEFT JOIN projects p ON p.id = t.project_id WHERE fq.id = ? AND fq.status = 'open'`).get(q.id) as { task_id: string | null; title: string; project: string | null } | undefined;
            if (fq) {
                questionTaskId = fq.task_id;
                questionContextTitle = fq.title;
                questionProject = fq.project;
                questionRole = questionRole ?? "Фабрика";
            }
        }
        try {
            const question = questionEnvelope(q);
            const items = question?.questions as {
                question: string;
            }[] | undefined;
            if (!items?.length)
                continue;
            tickets.push({ id: "question:" + q.id, kind: "question", title: items[0].question, body: items.slice(1).map(x => x.question).join("\n"), role: questionRole, role_id: q.role_id, task_id: questionTaskId, chat_id: q.chat_id, context_title: questionContextTitle, project: questionProject, created_at: q.created_at, question });
        }
        catch { /* A malformed legacy question must not hide other requests. */ }
    }
    if (!legacyTaskWorkEnabled()) return tickets.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
    for (const t of byId.values()) {
        if (t.needs_clarification && t.clarification_question?.trim())
            add(t, "clarification:" + t.id, "question", t.clarification_question.trim(), "Требуется уточнение задачи", t.request_created_at);
        // Заблокированная задача приходит во «Входящие» целиком, а не только
        // когда в тексте есть слово «владелец»: блокировка и есть остановка,
        // которую человек обязан разобрать (решение 19.11.2026).
        else if (t.agent_state === "blocked") {
            // Заголовок — суть причины, текст — причина целиком и то, что роль
            // успела написать. Пустое поле `blocked_reason` — обычное дело.
            const blocked = blockReason(t);
            const body = [clipByWord(blocked.reason, BLOCK_REASON_MAX)];
            if (blocked.guidance) body.push("Последнее от роли: " + clipByWord(blocked.guidance, BLOCK_REASON_MAX));
            body.push("Работа остановлена — нужно ваше участие");
            add(t, "blocked:" + t.id, "blocked", blockReasonHeadline(blocked.reason), body.join("\n\n"), t.decision_created_at);
        }
    }
    const steps = db.prepare(`SELECT s.id,s.task_id,s.title,s.result,s.agent_id,s.blocked_at,u.name AS role
 FROM subtasks s LEFT JOIN users u ON u.id=s.agent_id WHERE s.done=0 AND s.agent_state='blocked' AND s.block_type='needs_input'`).all() as {
        id: string;
        task_id: string;
        title: string;
        result: string | null;
        agent_id: string | null;
        blocked_at: string | null;
        role: string | null;
    }[];
    for (const s of steps) {
        const t = byId.get(s.task_id);
        if (!t)
            continue;
        add(t, "step:" + s.id, "blocked", s.result?.trim() || s.title, "Агент ждёт ваших данных или решения", s.blocked_at ?? t.created_at, s.agent_id, s.role);
    }
    const plans = db.prepare(`SELECT p.id,p.task_id,p.status,p.created_at,p.created_by,p.rationale,u.name AS role FROM task_collaboration_plans p LEFT JOIN users u ON u.id=p.created_by
 WHERE p.status='draft' AND NOT EXISTS(SELECT 1 FROM task_collaboration_plans newer WHERE newer.task_id=p.task_id AND newer.revision>p.revision)`).all() as {
        id: string;
        task_id: string;
        status: string;
        created_at: string;
        created_by: string;
        role: string | null;
        rationale: string;
    }[];
    for (const p of plans) {
        const t = byId.get(p.task_id);
        if (!t || t.agent_state === "in_progress" || tickets.some(x => x.id === "clarification:" + t.id))
            continue;
        add(t, "plan:" + p.id, "approval", "Согласовать план работы", p.rationale || "Проверьте этапы и исполнителей перед запуском", p.created_at, p.created_by, p.role);
    }
    const ops = db.prepare(`SELECT o.id,p.task_id,o.created_at,o.actor_id,u.name AS role,o.reason
 FROM task_collaboration_plan_ops o JOIN task_collaboration_plans p ON p.id=o.plan_id LEFT JOIN users u ON u.id=o.actor_id
 WHERE o.status='proposed' AND p.status='approved'`).all() as {
        id: string;
        task_id: string;
        created_at: string;
        actor_id: string | null;
        role: string | null;
        reason: string | null;
    }[];
    for (const o of ops) {
        const t = byId.get(o.task_id);
        if (t)
            add(t, "plan-op:" + o.id, "approval", "Согласовать изменение плана", o.reason || "Роль предложила изменение. Рассмотрите его в плане задачи.", o.created_at, o.actor_id, o.role);
    }
    // Drop only an exact textual duplicate of a task-level block; independent steps keep their own IDs.
    const unique = tickets.filter(x => !x.id.startsWith("blocked:") || !tickets.some(y => y.id.startsWith("step:") && y.task_id === x.task_id && y.title.trim() === x.title.trim()));
    return unique.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
}
