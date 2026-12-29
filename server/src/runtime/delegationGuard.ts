import { Type } from "typebox";
import db from "../db.js";
import {getSetting} from "../lib/serverSettings.js";
import { readChatWorkPlan, chatPlanView } from "../lib/subtaskWorkPlan.js";
import { roleUserId, roleTitle, allRoles } from "../roleRouting.js";
import { judgeDelegation } from "./delegationArbiter.js";
import type { Context } from "./universalTaskflow.js";

export const DELEGATION_GUIDANCE = "Сначала согласуй результат, границы и критерии, разложи работу и зависимости, зафиксируй план. Делегируй ради независимой параллельной работы ИЛИ изоляции отдельной цели; длительность сама по себе не основание. Определи результат помощника и точку возврата. Разрешение владельца действует в пределах активного плана, не только одного вызова; новые полномочия требуют отдельного согласия. Без подготовки сервер вернёт памятку без запуска; повтори с обоснованием. Прямое поручение в текущем сообщении владельца сервер распознаёт сам, без дополнительных обоснований и ссылок. Согласие на связанное предложение или самостоятельное делегирование проверяет локальный арбитр.";
/** A role title is data; recognize the title and ordinary Russian noun inflections,
 * without granting a command for a different named role. */
function roleMentionPattern(role: string): string {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const title = roleTitle(role).toLowerCase().replace(/ё/g, "е").trim();
  const aliases = [escape(role.toLowerCase()), escape(title)];
  const parts = title.split(/\s+/);
  const last = parts.pop() ?? "";
  if (/^[а-я]{4,}$/.test(last)) {
    const stem = last.endsWith("ь") ? last.slice(0, -1) : last;
    aliases.push([...parts.map(escape), escape(stem) + "(?:ь|я|ю|ем|е|а|у|ом|ы|и)?"].join("\\s+"));
  }
  return "(?:" + aliases.filter(Boolean).join("|") + ")(?![а-яa-z0-9_])";
}

/** Explicit current owner instruction to orchestrate a role or external agent. Deterministic
 * only for the authenticated current message, not quoted or hypothetical consent. */
export function isDirectOwnerDelegationCommand(text: string, requestedRole?: string): boolean {
  const normalized = String(text ?? "").toLowerCase().replace(/ё/g, "е")
    .replace(/«[^»]*»|“[^”]*”|"[^"]*"/g, " ").replace(/\s+/g, " ");
  if (/(?:^|[^а-яa-z0-9])(?:не\s+(?:надо|нужно|стоит|хочу|вызывай|вызови|повторяй|повтори|делегируй|запускай|делай|поручай|пиши|напиши|проси|попроси)|отмен[а-я]*|прекрат[а-я]*|хватит|запрещ[а-я]*|запрет[а-я]*|стоп)(?=$|[^а-яa-z0-9])/.test(normalized)) return false;
  if (/(?:можешь|можно|умеешь|способен)\s+ли(?=$|[^а-яa-z0-9])|(?:вчера|ранее|раньше)\s+(?:он\s+|ты\s+)?(?:сказал|писал|писали|говорил)/.test(normalized)) return false;
  if (requestedRole) {
    const target = roleMentionPattern(requestedRole);
    const commanded = new RegExp(
      "(?:^|[^а-яa-z0-9])(?:вызови|позови|привлеки|попроси|запусти|напиши|поручи|передай|делегируй|(?:тебе\\s+)?(?:надо|нужно|необходимо)\\s+(?:написать|вызвать|позвать|привлечь|попросить|запустить|поручить|передать|делегировать))\\s+(?:(?:нашему|нашего|пожалуйста|роль|роли|агенту|агента|субагенту|субагента)\\s+){0,2}" + target,
    );
    if (commanded.test(normalized)) return true;
    if (new RegExp("по моей просьбе[^.!?]{0,100}ты\\s+запускаешь\\s+" + target).test(normalized)) return true;
    if (requestedRole === "researcher" && /(?:в паре|совместно|вместе)\s+с\s+исследователем/.test(normalized)) return true;
    if (allRoles().some(role => role.key !== requestedRole && new RegExp("(?:^|[^а-яa-z0-9_])" + roleMentionPattern(role.key)).test(normalized))) return false;
  }
  const compact = normalized.replace(/[^a-zа-я0-9]+/g, "");
  const target = /(субагент|сабагент|subagent|вызов[а-я]{0,3}рол|привлеч[а-я]{0,3}рол|делегир[а-я]*)/.test(compact);
  const action = /(выз|позов|привлек|делегир|поруч|отправ|попроси|задай|спроси|пусть|повтор|запуст|протестир|давай)/.test(compact);
  return target && action;
}
export const delegationParameter = Type.Optional(Type.Object({
  item_id: Type.Optional(Type.String()),
  plan_revision: Type.Optional(Type.Integer()),
  owner_message_id: Type.Optional(Type.String({description: "Точный ID сообщения владельца (без префикса чата) при согласии на ранее предложенную работу; для прямой текущей команды не нужен. Не выдумывай ID."})),
  justification: Type.Optional(Type.Object({
    goal: Type.String(), boundaries: Type.String(), acceptance: Type.String(),
    decomposition: Type.String(), dependencies: Type.String(),
    own_work: Type.String({description: "Что делаешь сам; при изоляции допустимо обоснованное ожидание."}),
    return_point: Type.String(), scope_relation: Type.String(),
    purpose: Type.Union([Type.Literal("parallel"), Type.Literal("isolation")]),
  })),
}));
export const delegationArbiterEnabled = () => getSetting("delegation_arbiter_enabled");
function warning(reason: string) {
  return {content: [{type: "text" as const, text: JSON.stringify({accepted: false, code: "delegation_preparation_required", reason, guidance: DELEGATION_GUIDANCE})}]};
}
/** Called before enqueue, child creation or role-call budget changes. No permission is granted by the model. */
export async function delegationPreflight(context: Context, args: any, assignment: string) {
  // Owner-only policy toggle; no model, plan check or new authority when off.
  if (!delegationArbiterEnabled()) return null;
  if (!context.chatId) return warning("Для проверки нужен исходный чат и его согласованный план.");
  const actor = roleUserId(context.role);
  // The runtime supplies the trigger ID, not the model. A current owner's
  // explicit instruction needs no semantic arbitration or plan metadata.
  const currentOwner = db.prepare(`SELECT m.text FROM chat_messages m JOIN users u ON u.id=m.from_user_id
    WHERE m.chat_id=? AND m.id=? AND u.role='owner'`).get(context.chatId, context.messageId ?? "") as {text:string}|undefined;
  if (currentOwner && isDirectOwnerDelegationCommand(currentOwner.text, String(args?.role ?? ""))) return null;
  const plan = readChatWorkPlan(context.chatId, actor);
  const view = chatPlanView(context.chatId, actor);
  const input = args?.delegation ?? {};
  const j = input.justification ?? {};
  const messages = db.prepare(`SELECT m.id,m.from_user_id,m.text,m.reply_to_message_id,u.role
    FROM chat_messages m LEFT JOIN users u ON u.id=m.from_user_id
    WHERE m.chat_id=? AND m.created_at <= COALESCE((SELECT created_at FROM chat_messages WHERE id=?),datetime('now'))
    AND m.created_at >= COALESCE((SELECT created_at FROM chat_messages WHERE id=?),(SELECT created_at FROM chat_messages WHERE id=?),datetime('now'))
    AND (u.role='owner' OR m.from_user_id=?)
    ORDER BY m.created_at DESC,m.rowid DESC LIMIT 101`).all(context.chatId, context.messageId ?? "", plan?.source_message_id ?? "", context.messageId ?? "", actor) as any[];
  if (messages.length > 100) return warning("История согласования превышает безопасный бюджет арбитра; уточни актуальное разрешение владельца. Старое согласие не применяется без проверки возможного отзыва.");
  messages.reverse();
  const anchorIds = [plan?.source_message_id, input.owner_message_id].filter((id): id is string => typeof id === "string" && id.length > 0);
  for (const id of anchorIds) {
    if (messages.some(m => m.id === id)) continue;
    const m = db.prepare(`SELECT m.id,m.from_user_id,m.text,m.reply_to_message_id,u.role FROM chat_messages m
      LEFT JOIN users u ON u.id=m.from_user_id WHERE m.chat_id=? AND m.id=?`).get(context.chatId, id) as any;
    if (m) messages.unshift(m);
  }
  for (const m of [...messages]) {
    if (!m.reply_to_message_id || messages.some(row => row.id === m.reply_to_message_id)) continue;
    const parent = db.prepare(`SELECT m.id,m.from_user_id,m.text,m.reply_to_message_id,u.role FROM chat_messages m
      LEFT JOIN users u ON u.id=m.from_user_id WHERE m.chat_id=? AND m.id=?`).get(context.chatId, m.reply_to_message_id) as any;
    if (parent) messages.unshift(parent);
  }
  const evidence = messages.filter(m => m.role === "owner" || m.from_user_id === actor).map(m => ({
    id: String(m.id), author: (m.role === "owner" ? "owner" : "assistant") as "owner" | "assistant",
    text: String(m.text ?? ""), replyTo: m.reply_to_message_id ?? null,
  }));
  // Ambiguous or self-initiated delegation requires evidence and the arbiter.
  const active = plan?.status === "active" && view?.status === "active";
  const itemId = input.item_id ?? view?.current_item_id ?? "";
  if (input.owner_message_id && !evidence.some(m => m.id === input.owner_message_id && m.author === "owner"))
    return warning("Ссылка на поручение владельца не найдена в исходной переписке; уточни согласие.");
  if (active && input.plan_revision !== undefined && input.plan_revision !== plan.revision)
    return warning("План изменился: перечитай его и укажи актуальную ревизию.");
  const judgment = await judgeDelegation({
      plan: {id: plan?.source_message_id ?? "no-plan", revision: plan?.revision ?? 0,
        goal: active ? plan!.items.map(i => i.title).join("; ") : "Активного плана нет; допустима только прямая текущая команда владельца делегировать это задание.",
        items: active ? view!.items.map(i => ({id: i.id, title: i.title, state: i.state})) : []},
      itemId, assignment: assignment.slice(0, 6000), messages: evidence,
      preparation: {result: j.goal, boundaries: j.boundaries, criteria: j.acceptance,
        decomposition: j.decomposition, dependencies: j.dependencies, ownWork: j.own_work,
        returnPoint: j.return_point, justification: j.scope_relation},
    });
  if (!delegationArbiterEnabled()) return null;
  if (!judgment || judgment.confidence < 0.85) return warning("Локальный арбитр недоступен или связь с планом неоднозначна; уточни основания или спроси владельца.");
  if (judgment.expandsAccess) return warning("Обнаружено расширение полномочий: нужно отдельное согласование доступа, а не только делегирования.");
  if (judgment.ownerIntent === "revoked") return warning("Владелец отозвал разрешение делегировать.");
  if (plan && plan.status !== "active" && judgment.ownerIntent !== "approved") return warning("План закрыт или остановлен: нужно согласовать новый план.");
  if (active && judgment.scope !== "within_plan") return warning("Поручение вне границ плана или связь неоднозначна: согласуй новую цель.");
  if (judgment.ownerIntent === "approved") {
    // Without a live plan an old permission must not apply to a new task.
    if (!active && !judgment.approvalMessageIds.includes(context.messageId ?? ""))
      return warning("Без активного плана требуется текущая прямая команда владельца делегировать эту работу.");
  } else {
    if (!active || !view!.items.some(i => i.id === itemId && i.state !== "done"))
      return warning("Нужен активный согласованный план и его незавершённый пункт.");
    if (!["goal","boundaries","acceptance","decomposition","dependencies","own_work","return_point","scope_relation"].every(k => typeof j[k] === "string" && j[k].trim().length > 0)
      || !judgment.prepared || !["parallel","context_isolation"].includes(judgment.purpose))
      return warning("Укажи результат, границы, критерии, разбиение, зависимости, собственную работу и точку возврата; объясни пользу параллельности или изоляции.");
  }
  // Recheck after awaiting the arbiter: no stale decision may create a child.
  const latest = readChatWorkPlan(context.chatId, actor);
  if (plan && (!latest || latest.revision !== plan.revision || latest.source_message_id !== plan.source_message_id
    || (judgment.ownerIntent !== "approved" && latest.status !== "active")))
    return warning("План изменился во время оценки: повтори проверку с актуальным планом.");
  return null;
}
