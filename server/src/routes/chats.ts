import { chatEssencePanel } from "../runtime/essenceBatch.js";
import {mergeReadEvidence} from "../runtime/sessionReadEvidence.js";
import {readWorkspaceState} from "./chat-workspace.js";
import {isRemoteThreadOwner,remoteThreadPilotEnabled,remoteThreadState,remoteThreadEnvironments,remoteWorkspaceListing} from "../runtime/remoteThreadAccess.js";
import {RemoteThreadConflict} from "../runtime/remoteThreadState.js";
import {hasTwoThreadParticipants} from "../lib/threadRoleAccess.js";
import {linkScopeAnswerMessage} from "../runtime/changeScopeApprovalStore.js";
import { resumeFactoryRunWithAnswer } from "../runtime/factoryQuestions.js";
import { draftGoalIntake, GOAL_FIELDS } from "../lib/goalPlanDraft.js";
import { blockedChatModelRequest, withChatModelRequestScope } from "../runtime/chatModelRequests.js";
import { chatGoalForOwnerTurn, chatGoalView, ChatGoalConflict, createChatGoal, dismissChatGoal, goalQuestionAnswered, goalStillOpen, latestChatGoal, pauseChatGoalForFreshSession, publishChatGoal, resumeChatGoal, waitForGoalIntake, goalPreparation, setGoalPreparation, activateApprovedGoal, pauseGoalPreparation } from "../runtime/chatGoals.js";
import { backgroundOutputWasRead } from "../runtime/backgroundOutputAck.js";
import { assessRequiredClarification } from "../lib/chatRequiredClarification.js";
import { assignedChatWorkspace, type ChatWorkspaceDir } from "../lib/chatWorkspace.js";
import { startObservation, finishObservation } from "../lib/contextObservability.js";
import { hermesPilotEnabled } from "../runtime/hermesNativeChat.js";
import { roomActivity } from "../runtime/chatLiveActivity.js";
import {createChatSessionDetailsReader} from "../lib/chatSessionDetails.js";
import { crossChatNotice } from "../lib/crossChatNotice.js";
import { activeRun } from "../lib/runRegistry.js";
import { decideAutomatic } from "../runtime/automaticPolicy.js";
import { appendSkillsNote } from "../lib/skillCatalog.js";
import { finishTurnCommits } from "../runtime/turnCommits.js";
import { analyzeTurn, auditsForRun, detectNewSkill, markTurnReviewSkillSaved, readTurnReview, saveTurnReview, skillSnapshot, type TurnReview } from "../lib/turnReview.js";
import { syncChecklistMarkWithPlan, resolveChecklistItem } from "../lib/chatChecklistPlanSync.js";
import { observeChatMemory } from "../runtime/chatMemoryObserver.js";
import {roleChatInputData} from "../runtime/secretaryChatPrompt.js";
import {snapshotChatPreferences,messageThinkingLevel,readChatPreferences} from "../lib/chatSessionPreferences.js";
import { etagFor, etagMatches } from "../lib/etag.js";
import { closeDiscussion } from "../lib/discussionBudget.js";
import { activeSessionIdOf, continueSession, inheritedFrom, setSessionContextMode, sessionIdOfChat, type ContextMode } from "../lib/chatSessionModel.js";
import {canWithdrawChatMessage} from "../runtime/chatMessageWithdrawal.js";
import {visibleChatSql} from "../lib/serviceNoise.js";
import { extractQuickReplies, pullQuickReplies } from "../lib/quickReplies.js";
import { compactChatReportMaterials } from "../lib/chatReportMaterials.js";
// Порт «кто в чате» и чистый формат из нового дерева (владелец 01.12.2026):
// запрос к базе и сборка строки больше не живут в маршруте.
import { chatParticipantsReader } from "../lib/chatParticipants.js";
import { formatParticipants } from "../chat-core/context/participants.js";
import { replyTarget } from "../chat-core/context/replyTarget.js";
import {preparedReportMaterials} from "../runtime/chatPreparedMaterials.js";
import {chatExecutionMode,isCardHandoffCommand,type ChatExecutionMode} from "../runtime/chatExecutionMode.js";
import {offerChatSteering} from "../runtime/chatSteering.js";
import { archivedPersonalRoomId, autoTitleChat, ensurePersonalRoom, isDirectRoom, personalRoomOfDisabledRole, roomTurn, roomsSnapshot } from "../lib/chatRooms.js";
import {
  ChatItemSubmitError,
  ChatPlanWriteRejection,
  chatDeliveryRow,
  chatPlanView,
  chatPlanProcedureFindings,
  chatPlanViewOf,
  clearChatWorkPlan,
  readChatWorkPlan,
  readChatWorkPlans,
  chatPlanTree,
  saveChatWorkPlan,
  stopChatWorkPlan,
  submitChatWorkItem,
  validateWorkPlan,
} from "../lib/subtaskWorkPlan.js";
import {hasCoordinationCard,registerCoordinationOrigin,registerCoordinationOriginSelf,coordinationAnswered,coordinationCardData,updateCoordination,traceCoordination,markDeliveredToWork,markCoordinationAnswered} from "../runtime/chatCoordination.js";
import { clockLine } from "../lib/clockLine.js";
import { teamStructureText } from "../lib/teamStructure.js";
import { branchMembership } from "../runtime/branchPlan.js";
import { completeSecretaryBranch, shouldMirrorBranchResult } from "../runtime/secretaryVoiceBranch.js";
import { shouldFanOutOwnerMessage, branchSummaryLines, fanoutTitle, fanoutBranchAck, fanoutParentAck } from "../lib/chatOwnerFanout.js";
import { RESOLUTION_PLAN_BEACON, slotFromMention, slotLabels } from "../lib/slotResolution.js";
import { deliverChatToWork, slotWorkspace } from "../runtime/inProcessRun.js";
import { configureQueuedRelease, composerStatus, emitComposerStatus, enqueueQueued, queuedByKey, queuedById, queuedOfChat, sendQueued, takeQueued, type QueuedRow } from "../runtime/chatQueued.js";
import { HISTORY_SELECT, historyBefore, historyForSessionStart, historySince } from "../lib/chatHistoryModel.js";
import { attachmentDiskHint, type AttachmentRow } from "../lib/attachmentDiskHint.js";
import { UPLOAD_DIR } from "./attachments.js";
import {
  archiveChat,
  archiveRight,
  chatRoomRow,
  purgeChat,
  purgeRight,
  unarchiveChat,
  cleanupCandidates,
  runCleanup,
} from "../lib/chatArchive.js";
import { getProjectForWrite, getTaskForRead, isOwner, isRoleAuthor } from "../access.js";
import { externalRuntime, loadRoleRouting, roleUserId as roleUserIdOf } from "../roleRouting.js";
import { parseChatWorkMode, type ChatWorkMode } from "../runtime/chatWorkMode.js";
import { listChatCommands, parseSlashInvocation, resolveSlashCommand, type SlashInvocation } from "../runtime/chatCommands.js";
import { markChatContextCompacted, readChatContext, readChatListContext, resetChatContext } from "../runtime/chatContextUsage.js";
import { loadChatContextAssembly } from "../runtime/chatContextAssembly.js";
import { ensureResearchDocument,
  researchSources, RESEARCH_NO_SOURCES_WARNING } from "../runtime/chatResearchDocument.js";
import { exportChatEssence } from "../runtime/essenceMemoryExport.js";
import { renderInstruction } from "../lib/roleContextResolver.js";
// Чаты с ролями-агентами (владелец 21.09.2026, план
// docs/superpowers/plans/2026-09-21-chat-online-pi-runtime.md, этапы 1–2).
//
// Чат — отдельная сущность, которую создаёт пользователь: персональный (одна
// роль) или групповой (несколько ролей). Это НЕ старые каналы owner/agents —
// те живут как были; чаты аддитивны (миграции 053/054).
//
// Этап 2: при отправке сообщения в чат в дело вступает живая онлайн-сессия
// Пи (без задачи). Роль-адресат определяется так:
//   1) явная адресация в тексте (@architect, @qa, …) — приоритет;
//   2) в личном чате с одной ролью — она отвечает и без @ (адресация
//      неявная); в групповом и общем чате без @ никто не просыпается.
// Если адресат не определился — просто ложим сообщение в ленту, авто-ответа
// нет: молчание корректнее, чем ответ «не той» роли.
//
// Сериализация (B5, замечание Гермеса): deliverAgentReply всегда ставится в
// очередь на пару (chat_id, role_id), а не стартует параллельно. Два
// быстрых сообщения подряд на одну роль в одном чате получат ответы в том
// же порядке, в каком были присланы.
//
// Изоляция: онлайн-сессия НЕ трогает tasks/attempts/agent_state/аренду.
// Сессия живёт в chat_sessions и в памяти адаптера, и снять или сломать
// карточку через чат физически невозможно.
import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import db, { withOwnerChatCreation, ownerChatCreationAllowed, isChatCreationOwner } from "../db.js";
import { authOrApiToken } from "../auth.js";
import { broadcastToUsers } from "../ws.js";
import {
  chatRunFailureText, chatRunStopReason,
  fullerConclusion,
  selectChatReply,
  liveTurnsOfChat,
  liveV1MessagesOfChat,
  liveStepOfChat,
  LiveTurn,
  liveTurnForClient,
  startLiveTurn,
  unwrapRoleEnvelope,
  type SavedSteps,
} from "../runtime/chatLiveTurn.js";
import { evaluateAnswer, collectAnswerFacts, lookupAnswerReferences } from "../runtime/answerAttestation.js";
import { writeChatReviewAttempt } from "../runtime/chatReviewDiagnostics.js";
import { formatChatMessage, formatChatHistory, loadChatMessage } from "../lib/chatMessages.js";
import {
  answerQuestionRow,
  answerQuestionRowIfOpen,
  cancelQuestionsForChat,
  composerQuestionState,
  openQuestionOfChat,
  payloadOf,
  QuestionValidationError,
  questionById,
  questionReplyMessageId,
  renderAnswerText,
  validateAnswerPayload,
  type AnswerPayload,
} from "../lib/chatQuestions.js";
import { deliverAnswer } from "../lib/questionWait.js";
import { isHermesApproval, forwardHermesApproval } from "../runtime/hermesApprovalQuestions.js";
import { isT3Approval, forwardT3Approval } from "../runtime/t3ApprovalQuestions.js";
import { resolveServerChatAnswer } from "../lib/serverChatAnswer.js";
import { approvedGoalDraft, goalClarificationAnswers, goalClarificationID, isGoalDraftApproval, holdsClarifiedTurn, isBareLocalEventRequest, isBarePlaceRanking, isServerClarification, clarifiedChatRequest, serverClarificationPlainAnswer, storeChatClarification } from "../lib/chatGeoClarification.js";
import { answerFolderSearch, beginFolderSearch, folderSearchPlainAnswer, parseFolderSearch } from "../lib/chatFolderSearch.js";
import { alertByQuestion } from "../runtime/visorStore.js";
import { answerVisorQuestion } from "../runtime/taskflowVisor.js";
import { visorDecisionFromSelected } from "../runtime/visorHooks.js";
import { trimThinkingItems } from "../lib/dataRetention.js";
import { markLiveDraftSaved } from "../runtime/chatLiveDraft.js";
import {
  ChecklistItemError,
  checklistStateOfChat,
  checklistStateOfMessage,
  setChecklistItem,
} from "../lib/chatChecklist.js";
import { neutralizeBlockedPhoneCards, neutralizeBlockedPhoneCardOutput, inspectPhoneOpenUIReply, normalizePhoneOpenUIReply, phoneOpenUIDemoMessage, phoneOpenUIFailedReply, phoneOpenUIRepairPrompt } from "../lib/phoneOpenUIReply.js";
import { exhaustedRoleReplyFallback, normalizeRoleReplyV1, roleReplyCorrectionPrompt, salvageMarkdownFromJsonParseFailure, shouldRetryRoleReply, structuredOutputText } from "../lib/roleContractV1.js";
import { applyRoleFormat, roleFormatRefusal } from "../lib/roleFormat.js";
import { cancelledReplyText, failedReplyText } from "../lib/chatStopText.js";
import { normalizeWidgetBlocks } from "../lib/widgetNormalize.js";
import {
  ROLE_NAMES,
  roleTitle as titleOfRole,
  rolePromptText,
  type RoleName,
} from "../roleRouting.js";
import {
  enqueueChatReply,
  getChatSessionId,
  getChatSessionGeneration,
  adoptChatSessionGeneration,
  recordDurableDelivery,
  pickDurableDelivery,
  completeDurableDelivery,
  bumpChatGeneration,
} from "../runtime/chatSession.js";
import {
  currentChatGeneration,
  fenceMessageDelivery,
  fencePairDeliveries,
  observeDeliveryActivity,
} from "../runtime/chatQueue.js";
import { applyOwnerBoundary } from "../runtime/chatOwnerBoundary.js";
import {
  buildCheckpointForChat,
  acknowledgeCarriedCheckpoint,
  planChatResume,
  renderCheckpointPrompt,
  takeCarriedCheckpoint,
} from "../runtime/chatCheckpoint.js";
import {
  cancelChatRunsFor,
  waitChatRunsIdle,
  startChatRun,
} from "../runtime/PiRuntimeAdapter.js";
import {
  composeLayer,
} from "../lib/roleContextResolver.js";
import {
} from "../runtime/inProcessRun.js";
import { cancelTelegramProgress, captureTelegramFinal, captureTelegramProgress, foldQuestionWidget, startTelegramStream } from "../integrations/telegram.js";
import { isTelegramRoom, topicBindingOfRoom } from "../lib/telegramTopics.js";
import { botByBotId, defaultBot } from "../lib/telegramBots.js";
import { SECRETARY_CHAT_ID } from "../lib/secretaryReply.js";
import { getSetting } from "../lib/serverSettings.js";
import { scheduleChatContextDeletion } from "../runtime/chatContextDeletion.js";
import {
  attachmentRow,
  saveUploadedFile,
  UploadRejected,
} from "./attachments.js";
import {
  answerRoleQuestionsBy,
  evaluateRecipientAvailability,
  openRoleQuestion,
  recipientUserIdFor,
} from "../runtime/roleMessageWait.js";

const uid = () => crypto.randomUUID();

// Operation approvals are control signals, not conversation turns. Keep an
// auditable, hidden receipt for the existing API response shape (older iOS
// clients decode message), but never broadcast it or start a separate role run.
function closeOwnerOperation(questionId:string,chatId:string,ownerId:string,answer:AnswerPayload,text:string) {
  const id=uid();
  const committed=db.transaction(()=>{
    if(!answerQuestionRowIfOpen(questionId,answer))return false;
    db.prepare(`INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,message_type)
      VALUES(?,?,?,'chat',?,'background_event')`).run(id,ownerId,text,chatId);
    db.prepare("UPDATE chats SET updated_at=datetime('now') WHERE id=?").run(chatId);
    return true;
  })();
  if(!committed)return null;
  return {message:loadChatMessage(id),resumed:deliverAnswer(questionId,answer)};
}


/** Превью в списке чатов: без конверта, виджет и артефакт — словом, а не
 *  кодом. */
function previewText(text: string): string {
  return unwrapRoleEnvelope(text)
    .replace(/```(?:html|artifact)[^\n]*\n[\s\S]*?(?:```|$)/g, "✦ Интерактив")
    .replace(/```widget[^\n]*\n[\s\S]*?(?:```|$)/g, (block) => {
      const type = block.match(/"type"\s*:\s*"([a-z_]+)"/)?.[1];
      return type === "weather" ? "🌤 Погода" : "▦ Виджет";
    })
    .trim();
}

/** Сколько пунктов должно быть в чек-листе роли, чтобы владелец его видел.
 *  Владелец 01.12.2026: «убери этот момент, пусть даже с одним мне показывается» —
 *  прежнее правило 26.10.2026 («один-два пункта не показывать») отменено: план из
 *  одного пункта жил меньше минуты и исчезал, и владелец не видел, что роль
 *  вообще планировала работу. Закрытые планы по-прежнему не маячат (11.11.2026). */
export const OWNER_VISIBLE_PLAN_MIN_ITEMS = 1;

/** Показывать ли этот план владельцу: живой и непустой.
 *  С 01.12.2026 порог — один пункт: владелец хочет видеть, что роль планирует,
 *  даже если план короткий. Закрытые и пустые не показываются (11.11.2026). */
export function ownerVisiblePlan(plan: { items: unknown[]; status: string }): boolean {
  return plan.items.length >= OWNER_VISIBLE_PLAN_MIN_ITEMS && plan.status === "active";
}

type ChatKind = "direct" | "group";

/** Обычная комната меняет адресацию вместе с составом. Проектные группы,
 *  темы задач и исторический общий чат сохраняют групповой контракт. */
function syncChatKindFromMembers(chatId: string): void {
  db.prepare(`UPDATE chats SET kind = CASE
      WHEN (SELECT COUNT(*) FROM chat_members WHERE chat_id = chats.id) > 2
      THEN 'group' ELSE 'direct' END
    WHERE id = ? AND id <> 'chat-shared'
      AND project_id IS NULL AND parent_chat_id IS NULL AND task_id IS NULL`).run(chatId);
}

/** Владелец видит лички ролей, не будучи участником, — ему тоже шлём. */
function ownerIdsForChat(chatId: string): string[] {
  if (!isDirectRoom(chatId)) return [];
  return (db.prepare("SELECT id FROM users WHERE role='owner'").all() as Array<{ id: string }>).map((r) => r.id);
}

function memberIds(chatId: string): string[] {
  const ids = (
    db
      .prepare("SELECT member_id FROM chat_members WHERE chat_id = ?")
      .all(chatId) as Array<{ member_id: string }>
  ).map((r) => r.member_id).filter((id) => isMember(chatId,id));
  // Владелец не участник чата, но получает его события (29.11.2026).
  const owner = (db.prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1").get() as
    | { id?: string }
    | undefined)?.id;
  if (owner && !ids.includes(owner)) ids.push(owner);
  return ids;
}

function isMember(chatId: string, userId: string): boolean {
  // Владелец 29.11.2026: доступ всеобъемлющий, членство не нужно — чаты
  // принадлежат ролям, владелец только пишет им и читает переписку.
  if (isOwner(userId)) return true;
  const chat = db.prepare("SELECT project_id, parent_chat_id, call_role_id, task_id, room_kind FROM chats WHERE id = ?").get(chatId) as any;
  // Приватный проект (задача 9d583c58…): его чаты не видны никому, кроме
  // владельца трекера — иначе утечка через название группового чата
  // (оно равно имени проекта) и через task_title темы.
  if (chat?.project_id && !isOwner(userId)) {
    const meta = db
      .prepare("SELECT is_private, archived_at FROM projects WHERE id = ?")
      .get(chat.project_id) as
      | { is_private?: number | null; archived_at?: string | null }
      | undefined;
    if (meta?.is_private === 1) return false;
    // Архивный проект (карточка a1be7d63…): его чаты закрыты и с глаз
    // убраны — для всех, кроме владельца.
    if (meta?.archived_at) return false;
  }
  // Дочерняя комната вызова роли (call_role_id) — не тема проекта: её
  // видит участник, а не только владелец задачи (канон 02.12.2026 §3).
  if (chat?.parent_chat_id && !chat?.call_role_id) {
    const task=chat.task_id ? getTaskForRead(chat.task_id,userId) : null;
    if (!task || task.project_id !== chat.project_id) return false;
  }
  if (chat?.project_id && !chat.parent_chat_id && !getProjectForWrite(chat.project_id,userId)) {
    const teammate=db.prepare(`SELECT 1 FROM task_collaboration_plan_nodes n JOIN task_collaboration_plans p ON p.id=n.plan_id JOIN tasks t ON t.id=p.task_id JOIN users u ON u.role_key=n.role_key WHERE t.project_id=? AND p.status='approved' AND n.skipped_at IS NULL AND u.id=? AND u.type='ai'`).get(chat.project_id,userId);
    if(!teammate) return false;
  }
  // Личку двух ролей владелец читает, не будучи её участником (21.10.2026):
  // «нажал на Оркестратора — вижу, что к нему пришло от Помощника».
  if (isOwner(userId) && isDirectRoom(chatId)) return true;
  return !!db
    .prepare("SELECT 1 FROM chat_members WHERE chat_id = ? AND member_id = ?")
    .get(chatId, userId);
}

function roleAccountId(role: RoleName): string | null {
  const row = db
    .prepare(
      "SELECT id FROM users WHERE role_key = ? AND role = 'agent' AND type = 'ai'",
    )
    .get(role) as { id: string } | undefined;
  return row?.id ?? null;
}

function chatRow(chatId: string) {
  const chat = db.prepare("SELECT * FROM chats WHERE id = ?").get(chatId) as
    | { id: string; title: string | null; kind: ChatKind; created_by: string; task_id: string | null; created_at: string; updated_at: string }
    | undefined;
  if (!chat) return null;
  const members = db
    .prepare(
      `SELECT u.id, u.name, u.role, u.type, u.role_key, u.avatar_color, u.avatar_url, u.initials
         FROM chat_members cm JOIN users u ON u.id = cm.member_id
        WHERE cm.chat_id = ? ORDER BY cm.added_at`,
    )
    .all(chatId);
  const pinnedMessageId = (chat as any).pinned_message_id as string | null | undefined;
  const pinned = pinnedMessageId
    ? (db.prepare("SELECT id FROM chat_messages WHERE id = ?").get(pinnedMessageId) as
        | { id: string }
        | undefined)
    : undefined;
  return {
    ...chat,
    execution_mode: chatExecutionMode(chatId),
    slots: chat.task_id ? slotLabels(chat.task_id) : [],
    members,
    closed_at: (chat as any).closed_at ?? null,
    pinned_message_id: pinnedMessageId ?? null,
    pinned_message: pinned ? loadChatMessage(pinned.id) : null,
  };
}

/**
 * Бот и топик комнаты для списка чатов. Источник правды — привязка топика
 * (`telegram_topic_binding`) и реестр ботов; токена здесь нет и быть не может.
 */
function telegramOfRoom(chatId: string): { bot_id: string; bot_username: string | null; topic_title: string | null; thread_id: number | null } | null {
  if (!isTelegramRoom(chatId)) return null;
  const binding = chatId === SECRETARY_CHAT_ID ? null : topicBindingOfRoom(chatId);
  const botId = binding?.bot_id ?? defaultBot()?.bot_id ?? null;
  if (!botId) return null;
  const bot = botByBotId(botId);
  return {
    bot_id: botId,
    bot_username: bot?.username ?? null,
    topic_title: binding?.title ?? null,
    thread_id: binding?.thread_id ?? null,
  };
}

// «Записать как навык» под ответом роли (владелец 19.11.2026).
//
// Нажатие кнопки не пишет навык само: сервер кладёт в ленту просьбу
// владельца и запускает ход той же роли — оформить навык штатным механизмом
// роли (SKILL.md в её папке навыков, см. runtime/roleHome.ts). Имя
// сохранённого навыка возвращается в turn_review.skill_saved, поэтому
// повторное нажатие на то же сообщение — 409.
interface SkillReviewJob {
  chatId: string;
  role: RoleName;
  triggerMessageId: string;
  sourceMessageId: string;
  sourceReview: TurnReview;
}
type SkillReviewRunner = (job: SkillReviewJob) => Promise<void>;

/** Сообщения, для которых ход «записать навык» уже запущен (защита от двойного нажатия). */
const skillReviewPending = new Set<string>();

let skillReviewRunner: SkillReviewRunner | null = null;
/** Тестовая подмена: маршрут не поднимает настоящий ход роли. */
export function _setSkillReviewRunnerForTests(fn: SkillReviewRunner | null): void {
  skillReviewRunner = fn;
}

async function defaultSkillReviewRunner(job: SkillReviewJob): Promise<void> {
  const trigger = db
    .prepare("SELECT from_user_id, text FROM chat_messages WHERE id = ?")
    .get(job.triggerMessageId) as { from_user_id: string; text: string } | undefined;
  if (!trigger) return;
  const before = skillSnapshot(job.role);
  await dispatchRoleReplies({
    chatId: job.chatId,
    messageId: job.triggerMessageId,
    fromUserId: trigger.from_user_id,
    text: trigger.text,
    hop: 0,
    mode: "work",
  });
  // Навык мог появиться новой папкой или правкой SKILL.md — забираем самый свежий.
  const skill = detectNewSkill(job.role, before);
  if (skill) markTurnReviewSkillSaved(job.sourceMessageId, skill);
}

/** Вопрос Visor не должен будить роль: решение владельца разбирает сам
 *  наблюдатель. Возвращает true, если вопрос нашёлся и выбран ответ. */
async function maybeAnswerVisor(questionId: string, answer: AnswerPayload): Promise<boolean> {
  if (!alertByQuestion(questionId)) return false;
  const selected = answer.answers.flatMap((entry) => entry.selected ?? []);
  const decision = visorDecisionFromSelected(selected);
  if (decision) {
    try { await answerVisorQuestion(questionId, decision); }
    catch (error) { console.warn("[visor] решение владельца не применено:", error); }
  }
  return true;
}

/** Модель хода чата: явный выбор в сообщении главнее модели роли (владелец 08.12.2026). */
function explicitChatModel(triggerId: string, role: string | null): string | undefined {
  const chosen = (db.prepare("SELECT model FROM chat_messages WHERE id = ?").get(triggerId) as { model: string | null } | undefined)?.model;
  if (chosen) return chosen;
  // Grok Build chooses its own default; the Pi fallback is not a Grok model.
  if (role && externalRuntime(role) === "grok-build") return undefined;
  try { return role ? loadRoleRouting().models[role as RoleName] : undefined; } catch { return undefined; }
}

export async function registerChatsRoutes(app: FastifyInstance): Promise<void> {
  const authPre = authOrApiToken;
  // The chosen environment is a draft until the first accepted message.
  // Never infer role execution support from a generic machine-online flag.
  app.get<{Params:{id:string}}>("/api/threads/:id/remote-placement",{preHandler:authPre},async(req:any,reply)=>{
    if(!isRemoteThreadOwner(req.params.id,req.userId))return reply.code(404).send({error:"Тред Помощника не найден"});
    const state=remoteThreadState();
    return {enabled:remoteThreadPilotEnabled(),placement:state?.placement(req.params.id)??null,draft:state?.getDraft(req.params.id)??null,environments:remoteThreadEnvironments()};
  });
  app.put<{Params:{id:string}}>("/api/threads/:id/remote-placement",{preHandler:authPre},async(req:any,reply)=>{
    if(!isRemoteThreadOwner(req.params.id,req.userId))return reply.code(404).send({error:"Тред Помощника не найден"});
    const state=remoteThreadState();
    if(!state||!remoteThreadPilotEnabled())return reply.code(409).send({error:"Удалённое исполнение пока недоступно"});
    try {
      if(req.body?.environment_id===null){state.clear(req.params.id,req.userId);return {draft:null,workspace:readWorkspaceState(req.params.id)};}
      if(typeof req.body?.environment_id!=="string"||typeof req.body?.workspace_root!=="string")return reply.code(400).send({error:"Выбери машину и папку"});
      await remoteWorkspaceListing(req.body.environment_id,req.body.workspace_root);
      const draft=state.select({chatId:req.params.id,ownerId:req.userId,environmentId:req.body.environment_id,workspaceRoot:req.body.workspace_root});
      return {draft,workspace:readWorkspaceState(req.params.id)};
    } catch(error) {
      if(error instanceof Error)return reply.code(409).send({error:error.message,draft_kept:true});
      throw error;
    }
  });
  app.get<{Params:{id:string}}>("/api/threads/:id/goal",{preHandler:authPre},async(req:any,reply)=>{
    if(!isMember(req.params.id,req.userId))return reply.code(404).send({error:"Чат не найден"});
    return {goal:chatGoalView(latestChatGoal(req.params.id))};
  });

  app.delete<{Params:{id:string;goalId:string}}>("/api/threads/:id/goal/:goalId",{preHandler:authPre},async(req:any,reply)=>{
    const {id:chatId,goalId}=req.params;
    if(!isMember(chatId,req.userId))return reply.code(404).send({error:"Чат не найден"});
    if(!isOwner(req.userId) || isRoleAuthor(req.userId))
      return reply.code(403).send({error:"Убрать цель может только владелец"});
    try {
      const current=latestChatGoal(chatId);
      if(current && current.id===goalId && liveTurnsOfChat(chatId).some(turn =>
        turn.user_id===current.role_id && (turn.trigger_message_id===current.attempt_id || turn.trigger_message_id===goalId)))
        throw new ChatGoalConflict("Ход цели ещё выполняется. Сначала останови его.");
      const plan=dismissChatGoal(chatId,goalId);
      if(plan) for(const room of roomChatIds(chatId))
        broadcastToUsers(memberIds(room).concat(ownerIdsForChat(room)),{type:"chat:work_plan",chat_id:room,plan});
      publishChatGoal(chatId);
      emitComposerStatus(chatId);
      return {goal:null};
    } catch(error) {
      if(error instanceof ChatGoalConflict)
        return reply.code(409).send({code:"goal_not_dismissible",error:error.message});
      throw error;
    }
  });

  // Исправляем сохранённые раньше direct-комнаты с несколькими собеседниками
  // и группы, где осталась одна роль. История, участники и сессии сохраняются.
  db.transaction(() => {
    const ordinary = db.prepare(`SELECT id FROM chats WHERE id <> 'chat-shared'
      AND project_id IS NULL AND parent_chat_id IS NULL AND task_id IS NULL`).all() as Array<{id: string}>;
    for (const chat of ordinary) syncChatKindFromMembers(chat.id);
  })();

  // Поиск по чатам (владелец 08.11.2026: «а поиск бы обязательно ещё бы
  // сделал»). Ищем по названию комнаты, по имени роли и по тексту сообщений —
  // один ответ на все три источника, чтобы человеку не думать, где искать.
  // Слова соединяются через И, как в /api/search: «подрядчик аудит» находит
  // «Договор с подрядчиком по аудиту».
  app.get<{ Querystring: { q?: string; limit?: string } }>(
    "/api/threads/search",
    { preHandler: authPre },
    async (req: any) => {
      const query = String(req.query.q ?? "").trim();
      if (query.length < 2) return { results: [] };
      const userId = req.userId as string;
      const limit = Math.min(Math.max(Number(req.query.limit ?? 30) || 30, 1), 100);
      const words = query
        .toLowerCase()
        .split(/\s+/)
        .filter((w: string) => w.length > 0)
        .slice(0, 6);

      const MEMBERS = `(SELECT group_concat(u.name, ', ') FROM chat_members cm
        JOIN users u ON u.id = cm.member_id WHERE cm.chat_id = c.id)`;
      const SUBJECT = `COALESCE((SELECT t.title FROM tasks t WHERE t.id = c.task_id),
        (SELECT p.name FROM projects p WHERE p.id = c.project_id), '')`;
      const ALIVE = `COALESCE(m.message_type, '') != 'system'`;

      const wordConditions: string[] = [];
      const params: any[] = [];
      for (const _word of words) {
        wordConditions.push(
          `(lower_uni(c.title) LIKE ? OR lower_uni(${SUBJECT}) LIKE ?
            OR lower_uni(COALESCE(${MEMBERS}, '')) LIKE ?
            OR EXISTS (SELECT 1 FROM chat_messages m
                        WHERE m.chat_id = c.id AND ${ALIVE} AND lower_uni(m.text) LIKE ?))`,
        );
        params.push("%" + _word + "%", "%" + _word + "%", "%" + _word + "%", "%" + _word + "%");
      }

      // Подсветка: первое живое сообщение с самым длинным словом запроса.
      const snippetWord = words.slice().sort((a: string, b: string) => b.length - a.length)[0] ?? query;
      const rows = db
        .prepare(
          `SELECT c.id AS chat_id, c.title, c.kind, c.room_kind, c.task_id, c.project_id,
                  ${SUBJECT} AS subject,
                  c.updated_at AS last_at,
                  (SELECT m.text FROM chat_messages m
                    WHERE m.chat_id = c.id AND ${ALIVE} AND lower_uni(m.text) LIKE ?
                    ORDER BY m.created_at DESC LIMIT 1) AS hit_text,
                  (SELECT m.created_at FROM chat_messages m
                    WHERE m.chat_id = c.id AND ${ALIVE} AND lower_uni(m.text) LIKE ?
                    ORDER BY m.created_at DESC LIMIT 1) AS hit_at
             FROM chats c
            WHERE ${wordConditions.join("\n              AND ")}
            ORDER BY last_at DESC
            LIMIT ?`,
        )
        .all("%" + snippetWord + "%", "%" + snippetWord + "%", ...params, limit) as any[];

      // Кому что видно — тот же isMember, что у списка чатов: поиск не должен
      // показывать комнату, которую человек не открыл бы и руками.
      const results = rows
        .filter((row) => isMember(row.chat_id, userId))
        .map((row) => ({
          chat_id: row.chat_id,
          title: row.title ?? row.subject ?? "Чат",
          subject: row.subject || null,
          kind: row.kind,
          room_kind: row.room_kind,
          hit_text: row.hit_text ? String(row.hit_text).slice(0, 240) : null,
          hit_at: row.hit_at ?? null,
          last_at: row.last_at ?? null,
        }));
      return { results };
    },
  );

  // Поиск по СЫРЫМ сообщениям (владелец 02.12.2026: «у ролей должна быть
  // возможность пошариться в сырых ответах»). Отличие от /api/threads/search:
  // тот отвечает «в каком чате», этот — «какое сообщение и что в нём».
  // Источник тот же (chat_messages + lower_uni LIKE), чтобы не держать два
  // разных поиска по одной и той же переписке.
  app.get<{ Querystring: { q?: string; chat_id?: string; author?: string; since?: string; until?: string; limit?: string } }>(
    "/api/threads/messages/search",
    { preHandler: authPre },
    async (req: any, reply) => {
      const query = String(req.query.q ?? "").trim();
      if (query.length < 2) return { hits: [] };
      const scopedChat = String(req.query.chat_id ?? "").trim();
      if (scopedChat && !isMember(scopedChat, req.userId)) {
        return reply.code(404).send({ error: "Чат не найден" });
      }
      const author = String(req.query.author ?? "").trim().toLowerCase();
      const limit = Math.min(Math.max(Number(req.query.limit ?? 20) || 20, 1), 50);
      const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);

      const clauses = words.map(() => "lower_uni(m.text) LIKE ?");
      const params: any[] = words.map((word: string) => `%${word}%`);
      // Область: конкретный чат или всё, где я участник. Чужое не показываем.
      if (scopedChat) {
        clauses.push("m.chat_id = ?");
        params.push(scopedChat);
      } else {
        clauses.push("EXISTS (SELECT 1 FROM chat_members cm WHERE cm.chat_id = m.chat_id AND cm.member_id = ?)");
        params.push(req.userId);
      }
      if (author === "owner" || author === "role") {
        const op = author === "owner" ? "=" : "!=";
        clauses.push(
          `COALESCE((SELECT u.role FROM users u WHERE u.id = m.from_user_id), '') ${op} 'owner'`,
        );
      }
      if (req.query.since) {
        clauses.push("m.created_at >= ?");
        params.push(String(req.query.since));
      }
      if (req.query.until) {
        clauses.push("m.created_at <= ?");
        params.push(String(req.query.until));
      }

      const rows = db
        .prepare(
          `SELECT m.id, m.chat_id, m.created_at, m.text,
                  COALESCE((SELECT u.name FROM users u WHERE u.id = m.from_user_id), m.from_user_id) AS author_name,
                  COALESCE((SELECT u.role FROM users u WHERE u.id = m.from_user_id), '') AS author_role,
                  (SELECT COALESCE(c.title,
                             (SELECT t.title FROM tasks t WHERE t.id = c.task_id),
                             (SELECT p.name FROM projects p WHERE p.id = c.project_id),
                             c.id)
                     FROM chats c WHERE c.id = m.chat_id) AS chat_title
             FROM chat_messages m
            WHERE COALESCE(m.message_type, '') <> 'system'
              AND m.is_session_marker = 0
              AND ${clauses.join(" AND ")}
            ORDER BY m.created_at DESC, m.rowid DESC
            LIMIT ?`,
        )
        .all(...params, limit) as any[];

      return {
        hits: rows.map((row) => ({
          message_id: row.id,
          chat_id: row.chat_id,
          chat_title: row.chat_title ?? null,
          author: row.author_role === "owner" ? "owner" : "role",
          author_name: row.author_name,
          created_at: row.created_at,
          snippet: String(row.text).slice(0, 400),
        })),
      };
    },
  );

  // Выгрузка СМЫСЛОВ чата в память роли (владелец 02.12.2026). Два уровня:
  // память — тезисы и причины из журнала; сырой архив остаётся в сообщениях и
  // ищется инструментом, когда нужна точная формулировка. Повторный вызов
  // ничего не дублирует: у выгруженных записей стоит memory_synced_at.
  app.get<{Params:{id:string}}>("/api/threads/:id/essence", { preHandler: authPre }, async (req: any, reply) => {
    if (!isOwner(req.userId) || roleFromUserId(req.userId)) return reply.code(403).send({error:"Журнал видит владелец"});
    if (!db.prepare("SELECT 1 FROM chats c JOIN chat_members m ON m.chat_id=c.id WHERE c.id=? AND m.member_id=?")
      .get(req.params.id,req.userId)) return reply.code(404).send({error:"Чат не найден"});
    reply.header("Cache-Control", "no-store");
    return chatEssencePanel(req.params.id);
  });

  app.post("/api/threads/:id/essence/export", { preHandler: authPre }, async (req: any, reply) => {
    const me = db.prepare("SELECT role FROM users WHERE id = ?").get(req.userId) as { role?: string } | undefined;
    if (me?.role !== "owner") {
      return reply.code(403).send({ error: "Выгрузку журнала в память делает владелец" });
    }
    const chatId = String(req.params.id);
    if (!isMember(chatId, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
    // Ручная кнопка выгружает ВСЁ по чату: владелец сам решает, что пора в память.
    return await exportChatEssence(chatId);
  });

  app.get("/api/threads/:id/topics",{preHandler:authPre},async(req:any,reply)=>{
    if (!isMember(req.params.id,req.userId)) return reply.code(404).send({error:"Чат не найден"});
    // Топики чата: у личной комнаты — комнаты задач её роли, у остальных —
    // вложенные чаты (ветки прежней модели). Закрытые в списке не копятся
    // (владелец 07.10.2026); весь список — с include_closed=1.
    const includeClosed = String(req.query?.include_closed ?? "") === "1";
    const rows = db.prepare("SELECT id,task_id,room_kind,closed_at FROM chats WHERE parent_chat_id=? ORDER BY updated_at DESC,id").all(req.params.id) as Array<{id:string;task_id:string|null;room_kind:string|null;closed_at:string|null}>;
    return {chats:rows.filter(c=>isMember(c.id,req.userId) && (includeClosed || !c.closed_at)).map(c=>({
      ...chatRow(c.id),
      unread_count:(db.prepare(`SELECT COUNT(*) AS n FROM chat_messages WHERE ${visibleChatSql()} AND chat_id=? AND from_user_id != ? AND from_user_id != 'taskflow_system' AND created_at > COALESCE((SELECT last_read_at FROM chat_members WHERE chat_id=? AND member_id=?),'1970-01-01')`).get(c.id,req.userId,c.id,req.userId) as {n:number}).n,
    }))};
  });

  // Reopen the real owner↔role conversation, including a conversation the
  // role created earlier. Keeping the same room preserves history and receipts.
  app.post<{Body:{role_id?:unknown}}>("/api/threads/with-role",{preHandler:authPre},async(req:any,reply)=>{
    const me=db.prepare("SELECT role FROM users WHERE id=?").get(req.userId) as {role:string}|undefined;
    if(!isChatCreationOwner(req.userId))return reply.code(403).send({error:"Личный чат роли открывает владелец"});
    const roleId=typeof req.body?.role_id==="string"?req.body.role_id.trim():"";
    const active=db.prepare("SELECT 1 FROM users WHERE id=? AND COALESCE(archived,0)=0").get(roleId);
    if(!active || !roleFromUserId(roleId))return reply.code(400).send({error:"Нужна действующая роль"});
    // Личная комната роли — по назначению, а не «первый чат на двоих»:
    // иначе подбиралась служебная «Передача принятых изменений» (21.10.2026).
    const pilot = process.env.TASKFLOW_HERMES_NATIVE_CHAT;
    if (roleId === "role_hermes" && pilot) {
      const room = db.prepare(`SELECT id FROM chats WHERE id=? AND created_by=?
        AND closed_at IS NULL AND archived_at IS NULL AND
        (SELECT COUNT(*) FROM chat_members WHERE chat_id=chats.id)=2`).get(pilot,req.userId);
      if (room && isMember(pilot,req.userId) && isMember(pilot,roleId)) return {chat:chatRow(pilot)};
    }
    const id=ensurePersonalRoom(roleId,req.userId);
    if (!id && archivedPersonalRoomId(roleId))
      return reply.code(409).send({error:"Личная комната в архиве. Сначала верните её из архива."});
    if(!id)return reply.code(400).send({error:"Нужна действующая роль"});
    return {chat:chatRow(id)};
  });

  // Создать чат. member_ids — роли-агенты (или любые существующие учётки).
  // Создатель добавляется участником автоматически: он — сторона разговора.
  app.post<{
    Body: { title?: string; kind?: string; member_ids?: string[]; task_id?: string | null };
  }>("/api/threads", { preHandler: authPre }, async (req: any, reply) => {
    if (!isChatCreationOwner(req.userId)) return reply.code(403).send({error:"Создавать чаты может только владелец"});
    if (req.body?.task_id) return reply.code(410).send({error:"Обсуждение задачи идёт в комментариях карточки"});
    // Existing clients may still send kind; it is not a user-facing thread type.
    // Infer addressing solely from the real members. Reject empty/self-only threads.
    const requested = Array.isArray(req.body?.member_ids)
      ? req.body!.member_ids.filter((m: unknown) => typeof m === "string" && m)
      : [];
    const all = [...new Set([req.userId, ...requested])];
    if (all.length < 2)
      return reply.code(400).send({error:"Нужен хотя бы один другой участник треда"});
    const kind:ChatKind=all.length===2?"direct":"group"; // compatibility projection only
    const placeholders = all.map(() => "?").join(",");
    // B3 (проверка Гермеса 21.09.2026): архивную учётку (миграция 040)
    // в участники не берём — она уже выведена из работы и ответить не сможет,
    // а список и состав только засоряет.
    const found = (
      db
        .prepare(
          `SELECT id FROM users WHERE id IN (${placeholders}) AND COALESCE(archived, 0) = 0`,
        )
        .all(...all) as Array<{ id: string }>
    ).map((r) => r.id);
    const missing = all.filter((id) => !found.includes(id));
    if (missing.length)
      return reply.code(400).send({ error: `нет таких участников: ${missing.join(", ")}` });

    const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 200) : null;
    const taskId = req.body?.task_id || null;
    if (taskId) {
      const t = db.prepare("SELECT id FROM tasks WHERE id = ?").get(taskId);
      if (!t) return reply.code(400).send({ error: "нет такой задачи" });
    }

    const id = uid();
    const txn = db.transaction(() => {
      db.prepare(
        `INSERT INTO chats (id, title, kind, created_by, task_id) VALUES (?, ?, ?, ?, ?)`,
      ).run(id, title, kind, req.userId, taskId);
      const ins = db.prepare(
        "INSERT INTO chat_members (chat_id, member_id) VALUES (?, ?)",
      );
      for (const m of all) ins.run(id, m);
      syncChatKindFromMembers(id);
    });
    withOwnerChatCreation(req.userId, txn);

    return { chat: chatRow(id) };
  });

  // Ветка от сообщения (владелец 14.10.2026): новый чат с теми же
  // участниками, первым сообщением — копия исходного от того же автора.
  // У ветки своя сессия роли: первый ход получит историю ветки (с этой
  // копией), а основной разговор её переписку не увидит.
  app.post<{ Params: { id: string }; Body: { message_id?: string } }>(
    "/api/threads/:id/branch", { preHandler: authPre }, async (req: any, reply) => {
      if (!isChatCreationOwner(req.userId)) return reply.code(403).send({error:"Создавать чаты может только владелец"});
      const parentId = req.params.id;
      if (!isMember(parentId, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
      if(remoteThreadState()?.placement(parentId))
        return reply.code(409).send({error:"Ветвление удалённой сессии пока не перенесено. Создай новый тред и выбери ту же машину; на ВМ автоматически не переношу."});

      const source = db.prepare("SELECT id, from_user_id, text FROM chat_messages WHERE id = ? AND chat_id = ?")
        .get(String(req.body?.message_id ?? ""), parentId) as { id: string; from_user_id: string; text: string } | undefined;
      if (!source) return reply.code(404).send({ error: "Сообщение не найдено в этом чате" });
      const parent = db.prepare("SELECT kind FROM chats WHERE id = ?").get(parentId) as { kind: ChatKind };
      const firstLine = unwrapRoleEnvelope(source.text).split("\n").map(l => l.replace(/[#*`>_-]/g, "").trim()).find(Boolean) ?? "сообщение";
      const title = "Ветка: " + (firstLine.length > 60 ? firstLine.slice(0, 59) + "…" : firstLine);
      // Режим контекста ветки (§2): fresh — с чистого листа, inherited —
      // снимок родительской сессии до точки ответвления, explicit — только
      // явно переданный материал. По умолчанию explicit, как решает триггер.
      const requestedMode = String(req.body?.context_mode ?? "explicit");
      if (!["fresh", "inherited", "explicit"].includes(requestedMode))
        return reply.code(400).send({ error: "Неизвестный режим контекста" });
      const id = uid();
      withOwnerChatCreation(req.userId, () => {
        db.prepare("INSERT INTO chats (id, title, kind, created_by, branch_of_chat_id, branch_of_message_id) VALUES (?, ?, ?, ?, ?, ?)")
          .run(id, title, parent.kind, req.userId, parentId, source.id);
        db.prepare("INSERT INTO chat_members (chat_id, member_id) SELECT ?, member_id FROM chat_members WHERE chat_id = ?").run(id, parentId);
        db.prepare("INSERT INTO chat_members (chat_id, member_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(id, req.userId);
        db.prepare("INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id) VALUES (?, ?, ?, 'chat', ?)")
          .run(uid(), source.from_user_id, unwrapRoleEnvelope(source.text), id);
      });
      if (requestedMode !== "explicit") {
        const applied = setSessionContextMode(id, sessionIdOfChat(id), requestedMode as ContextMode, {
          forkedFromSessionId: activeSessionIdOf(parentId), forkedAtMessageId: source.id,
        });
        if (!applied.ok) return reply.code(400).send({ error: applied.error ?? "Режим контекста не применён" });
      }
      return { chat: chatRow(id), context_mode: requestedMode };
    });

  // Мои чаты: где я участник. С превью последнего сообщения и числом
  // непрочитанных (владелец 21.09.2026: бейдж в строке списка чатов,
  // LOCK-195). Сортировка — по `updated_at`: он обновляется на каждое
  // сообщение (см. POST /:id/messages), то есть чат с свежей перепиской
  // всегда наверху.
  // Панель «Комнаты» (21.10.2026): Общая, личные комнаты ролей и их лички.
  app.get("/api/threads/rooms", { preHandler: authPre }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "Комнаты видит владелец" });
    return roomsSnapshot(previewText);
  });

  app.get("/api/threads", { preHandler: authPre }, async (req: any, reply: any) => {
    const includeClosed = String(req.query?.include_closed ?? "") === "1";
    // Владелец видит все чаты ролей (29.11.2026): он не участник, но
    // доступ у него всеобъемлющий. Дочерние сессии вызова ролей (владелец
    // 07.12.2026) тоже отдаём — клиент рисует их деревом под родителем.
    const rows = (isOwner(req.userId)
      ? db.prepare(`SELECT c.* FROM chats c ORDER BY c.updated_at DESC`).all()
      : db
          .prepare(
            `SELECT c.* FROM chats c
               JOIN chat_members cm ON cm.chat_id = c.id
              WHERE cm.member_id = ? AND c.call_role_id IS NULL
              ORDER BY c.updated_at DESC`,
          )
          .all(req.userId)) as Array<{ id: string; task_id: string | null; parent_chat_id: string | null; closed_at: string | null; workspace:string|null }>;
    // Тело собираем ОТДЕЛЬНО, до отпечатка: при совпадении мы отдаём 0 байт,
    // а не пересобираем список ради пересчёта хеша (тот же приём, что в
    // списке задач — `routes/tasks.ts`).
    const readChatSessionDetails = createChatSessionDetailsReader();
    const body = {
      // Личная комната выключенной роли из рабочего списка убрана (владелец
      // 15.11.2026): роль не работает, её не предлагают открыть. Сама переписка
      // остаётся в базе и открывается по id. Групповые чаты с выключенным
      // участником не прячем: история команды важнее состава.
      chats: rows.filter((c) => isMember(c.id,req.userId) && !personalRoomOfDisabledRole(c.id) && (includeClosed || !c.closed_at)).map((c) => {
        // Имя отправителя — превью группы идёт с ним («QA: проверка
        // прошла»), счётчики вложений — чтобы клиент мог показать
        // «Голосовое»/«Файл» вместо пустой строки (у голосового текста нет).
        const last = db
          .prepare(
            `SELECT m.text, m.created_at, m.from_user_id,
                    f.name AS from_user_name,
                    (SELECT COUNT(*) FROM attachments a
                      WHERE a.chat_message_id = m.id) AS attachment_count,
                    (SELECT COUNT(*) FROM attachments a
                      WHERE a.chat_message_id = m.id
                        AND (a.mime LIKE 'audio/%' OR a.file_name LIKE '%.m4a')) AS audio_count
               FROM chat_messages m
               LEFT JOIN users f ON f.id = m.from_user_id
              WHERE m.chat_id = ? AND ${visibleChatSql("m")}
              ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`,
          )
          .get(c.id) as
          | {
              text: string;
              created_at: string;
              from_user_id: string;
              from_user_name: string | null;
              attachment_count: number;
              audio_count: number;
            }
          | undefined;
        // Отметка прочтения — на участнике (миграция 055). Нет строки —
        // значит чат новее миграции и участник ещё не открывал его.
        const read = db
          .prepare(
            "SELECT last_read_at FROM chat_members WHERE chat_id = ? AND member_id = ?",
          )
          .get(c.id, req.userId) as { last_read_at: string } | undefined;
        const { n: unread } = db
          .prepare(
            `SELECT COUNT(*) AS n FROM chat_messages
              WHERE chat_id = ? AND from_user_id != ? AND from_user_id != 'taskflow_system' AND created_at > ? AND ${visibleChatSql()}`,
          )
          .get(c.id, req.userId, read?.last_read_at ?? "1970-01-01 00:00:00") as {
          n: number;
        };
        return {
          ...chatRow(c.id),
          last_message: last
            ? { ...last, text: typeof last.text === "string" ? previewText(last.text) : last.text }
            : null,
          unread_count: unread,
          // Ход роли в этой комнате: идёт / чем кончился (владелец 27.10.2026).
          turn: roomTurn(c.id),
          context_usage: readChatListContext(c.id),
          ...readChatSessionDetails(c.id,c.workspace),
          // Название задачи для пометки в строке списка: по ней видно, какой
          // чат за какой задачей (владелец 21.09.2026, LOCK-195).
          task_title: c.task_id
            ? ((
                db.prepare("SELECT title FROM tasks WHERE id = ?").get(c.task_id) as
                  | { title: string }
                  | undefined
              )?.title ?? null)
            : null,
          // Проект сессии для группировки списка (21.10.2026): у проектного
          // чата — свой, у сессии задачи («Заминки», тема) — проект задачи.
          project_name: (db.prepare(`SELECT p.name FROM projects p WHERE p.id = COALESCE(?, (SELECT project_id FROM tasks WHERE id = ?))`)
            .get((c as any).project_id ?? null, c.task_id ?? null) as { name: string } | undefined)?.name ?? null,
          // Сессия за ботом (схема нескольких ботов): у комнаты топика — свой
          // бот и название топика, у комнаты Секретаря — бот по умолчанию.
          // Приложение показывает «@бот · топик» и группирует папки по боту;
          // новой колонки в `chats` для этого не нужно.
          telegram: telegramOfRoom(c.id),
        };
      }),
    };
    // Соль — по вызывающему: тело списка у разных людей может совпасть, а без
    // соли один клиент получил бы 304 по чужому отпечатку.
    const etag = etagFor(JSON.stringify(body), req.userId);
    reply.header("ETag", etag);
    const ifNoneMatch = req.headers["if-none-match"];
    if (typeof ifNoneMatch === "string" && etagMatches(ifNoneMatch, etag)) {
      return reply.code(304).send();
    }
    reply.type("application/json; charset=utf-8");
    return reply.send(body);
  });

  // Комнаты вызова роли сессии (владелец 28.10.2026): роли, вызванные
  // инструментом taskflow_call_role, работают в своих комнатах-ветках.
  // В списке сессий их нет (см. GET /api/threads) — они живут в боковой
  // панели сессии: по ролям, со статусом (открыта / завершена / сбой).
  app.get<{ Params: { id: string } }>(
    "/api/threads/:id/call-rooms",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      if (!isMember(chatId, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      const rooms = db
        .prepare(
          `SELECT c.id, c.title, c.call_role_id AS role_id, c.call_state AS state,
                  c.created_at, c.closed_at,
                  (SELECT COUNT(*) FROM chat_messages m WHERE m.chat_id = c.id) AS message_count
             FROM chats c
            WHERE COALESCE(c.branch_of_chat_id, c.parent_chat_id) = ? AND c.call_role_id IS NOT NULL AND c.archived_at IS NULL
            ORDER BY c.created_at DESC`,
        )
        .all(chatId) as Array<{
          id: string;
          title: string | null;
          role_id: string;
          state: string | null;
          created_at: string;
          closed_at: string | null;
          message_count: number;
        }>;
      return {
        rooms: rooms.map((room) => {
          const roleName = (
            db.prepare("SELECT name FROM users WHERE id = ?").get(room.role_id) as { name?: string } | undefined
          )?.name ?? room.role_id;
          const question = db
            .prepare(
              "SELECT text FROM chat_messages WHERE chat_id = ? AND from_user_id != ? ORDER BY rowid LIMIT 1",
            )
            .get(room.id, room.role_id) as { text: string } | undefined;
          const answer = db
            .prepare(
              "SELECT text FROM chat_messages WHERE chat_id = ? AND from_user_id = ? AND reply_to_message_id IS NOT NULL ORDER BY rowid DESC LIMIT 1",
            )
            .get(room.id, room.role_id) as { text: string } | undefined;
          const unread = db
            .prepare(
              `SELECT COUNT(*) AS n FROM chat_messages
                WHERE chat_id = ? AND from_user_id != ?
                  AND created_at > COALESCE((SELECT last_read_at FROM chat_members WHERE chat_id = ? AND member_id = ?), '1970-01-01')`,
            )
            .get(room.id, req.userId, room.id, req.userId) as { n: number };
          return {
            id: room.id,
            title: room.title,
            role_id: room.role_id,
            role_name: roleName,
            // «open» — роль работает, «finished» — выжимка ушла в главную
            // сессию, «failed» — ход роли не состоялся.
            state: room.state ?? "open",
            question: question?.text ?? "",
            answer_preview: answer ? previewText(answer.text) : "",
            message_count: room.message_count,
            unread_count: unread.n,
            created_at: room.created_at,
            closed_at: room.closed_at,
          };
        }),
      };
    },
  );

  // Один чат с участниками. Доступ — только участнику.
  app.get<{ Params: { id: string } }>(
    "/api/threads/:id",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isMember(req.params.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      const chat = chatRow(req.params.id);
      if (!chat) return reply.code(404).send({ error: "Чат не найден" });
      return { chat };
    },
  );

  // Изменить чат (создатель): название и/или привязку к задаче.
  //
  // Про привязку. Привязка — то, что выводит переписку в ленту задачи:
  // `routes/tasks.ts` подмешивает сообщения привязанных чатов в `comments`
  // (владелец 21.09.2026, LOCK-195). Перепривязка переносит и УЖЕ написанные
  // сообщения чата: иначе после привязки лента задачи показала бы только новую
  // переписку, а весь разговор до неё остался бы невидимым — человек ждёт
  // обратного. Сообщения, привязанные к другой задаче явно (через task_id в
  // теле отправки), не трогаем: их привязка сильнее чатовой.
  //
  // Про название (владелец 21.09.2026: «переименовывать почему-то я не умею
  // этот чат»). Пустое или пробельное название — это `NULL`: тогда список и
  // шапка показывают состав участников, как у группы без названия.
  app.patch<{
    Params: { id: string };
    Body: { task_id?: string | null; title?: string | null; project_id?: string | null };
  }>(
    "/api/threads/:id",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isMember(req.params.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      const chat = db
        .prepare<[string], { created_by: string; task_id: string | null }>(
          "SELECT created_by, task_id FROM chats WHERE id = ?",
        )
        .get(req.params.id);
      if (!chat) return reply.code(404).send({ error: "Чат не найден" });
      if (chat.created_by !== req.userId)
        return reply.code(403).send({ error: "менять чат может создатель" });

      const hasTask = Object.prototype.hasOwnProperty.call(req.body ?? {}, "task_id");
      const hasTitle = Object.prototype.hasOwnProperty.call(req.body ?? {}, "title");
      // Папка сессии (владелец 12.11.2026): сессию кладут в проект — так
      // Помощник получает память и контекст проекта, а задачи из разговора
      // живут в той же «папке». Комнаты задач и служебные комнаты не трогаем.
      const hasProject = Object.prototype.hasOwnProperty.call(req.body ?? {}, "project_id");
      if (!hasTask && !hasTitle && !hasProject)
        return reply.code(400).send({ error: "нечего менять" });

      const managed=db.prepare("SELECT project_id, task_id, room_kind FROM chats WHERE id=?").get(req.params.id) as any;
      if (hasTask && managed?.project_id) return reply.code(409).send({error:"Тему проекта нельзя перепривязать"});
      const rawProject = req.body?.project_id;
      const projectId = typeof rawProject === "string" && rawProject ? rawProject : null;
      if (hasProject && managed?.task_id)
        return reply.code(409).send({ error: "В проект кладутся только сессии, не служебные комнаты" });
      if (hasProject && projectId && !db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId))
        return reply.code(400).send({ error: "нет такого проекта" });
      const rawTask = req.body?.task_id;
      const taskId = typeof rawTask === "string" && rawTask ? rawTask : null;
      if (hasTask && taskId && !db.prepare("SELECT id FROM tasks WHERE id = ?").get(taskId))
        return reply.code(400).send({ error: "нет такой задачи" });

      const title = hasTitle
        ? (typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 200) : "") || null
        : null;

      const previous = chat.task_id;
      const txn = db.transaction(() => {
        if (hasTitle) {
          db.prepare("UPDATE chats SET title = ? WHERE id = ?").run(title, req.params.id);
        }
        if (hasProject) {
          db.prepare("UPDATE chats SET project_id = ? WHERE id = ?").run(projectId, req.params.id);
        }
        if (hasTask) {
          db.prepare("UPDATE chats SET task_id = ? WHERE id = ?").run(taskId, req.params.id);
          const scope = previous ? "task_id IS NULL OR task_id = ?" : "task_id IS NULL";
          const params = previous
            ? [taskId, req.params.id, previous]
            : [taskId, req.params.id];
          db.prepare(
            `UPDATE chat_messages SET task_id = ?
              WHERE chat_id = ? AND channel = 'chat' AND (${scope})`,
          ).run(...params);
        }
      });
      txn();

      return { chat: chatRow(req.params.id) };
    },
  );

  // Закрыть или вернуть сессию (21.10.2026): закрытая уходит из списка в
  // фильтр «Закрытые», история сохраняется. Постоянные комнаты не закрываются.
  app.post<{ Params: { id: string }; Body: { closed?: unknown } }>(
    "/api/threads/:id/close",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) return reply.code(403).send({ error: "Закрывает сессию владелец" });
      const chat = db.prepare("SELECT id, room_kind, archived_at FROM chats WHERE id=?").get(req.params.id) as { id: string; room_kind: string | null; archived_at: string | null } | undefined;
      if (!chat || !isMember(chat.id, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
      if (chat.room_kind === "personal" || chat.room_kind === "dm" || chat.room_kind === "common")
        return reply.code(409).send({ error: "Постоянную комнату закрыть нельзя" });
      const closed = req.body?.closed !== false;
      // Убранный чат в список не возвращается: уборка — это не «закрыть и
      // потом открыть», а спрятать пустую комнату навсегда.
      if (!closed && chat.archived_at)
        return reply.code(409).send({ error: "Убранный в архив чат вернуть нельзя" });
      db.prepare("UPDATE chats SET closed_at = CASE WHEN ? THEN COALESCE(closed_at, datetime('now')) ELSE NULL END WHERE id=?").run(closed ? 1 : 0, chat.id);
      // Закрытый чат — не место для ответа: открытые вопросы снимаем сразу,
      // иначе они висят в «Нужен ответ» без возможности ответить (31.10.2026).
      if (closed) cancelQuestionsForChat(chat.id);
      // Закрытая комната — ходы ролей в ней обрываем (владелец 27.10.2026).
      if (closed) await stopRoomRuns(chat.id, "owner_close");
      // Сессию закрыли: разговор окончен, ждать тишины незачем (владелец 05.11.2026).
      if (closed) void observeChatMemory(chat.id).catch((error) => console.warn("[chat-memory-observer]", error));
      // Ветка закрыта — её сводка уходит в комнату-родитель, к основной роли.
      const branch = db.prepare("SELECT COALESCE(branch_of_chat_id, parent_chat_id) AS parent_chat_id, title FROM chats WHERE id=?").get(chat.id) as
        | { parent_chat_id: string | null; title: string | null }
        | undefined;
      if (closed && branch?.parent_chat_id) {
        try {
          const answers = (db
            .prepare("SELECT text FROM chat_messages WHERE chat_id = ? AND from_user_id LIKE 'role_%' ORDER BY created_at")
            .all(chat.id) as Array<{ text: string }>).map((row) => unwrapRoleEnvelope(row.text));
          const lines = branchSummaryLines(answers);
          const summaryId = uid();
          const summary =
            "Ветка «" + String(branch.title ?? "").replace(/^Ветка:\s*/, "") + "» закрыта." +
            (lines.length ? "\nИтог: " + lines.join(" · ") : "");
          db.prepare("INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, message_type) VALUES (?, ?, ?, 'chat', ?, 'system')")
            .run(summaryId, req.userId, summary, branch.parent_chat_id);
          broadcastToUsers(memberIds(branch.parent_chat_id), { type: "chat:new", message: loadChatMessage(summaryId) });
        } catch (error) {
          console.warn("[chats] сводка закрытой ветки не ушла в родителя:", error instanceof Error ? error.message : error);
        }
      }
      return { chat: chatRow(chat.id) };
    },
  );

  // Закрепить сообщение чата (создатель или владелец). Закреплённое
  // показывается баром в шапке — в общем чате это регламент. Регламент
  // обновляется только явным действием, а не серверным автообновлением.
  app.post<{ Params: { id: string }; Body: { message_id?: string | null } }>(
    "/api/threads/:id/pin",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isMember(req.params.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      const messageId =
        typeof req.body?.message_id === "string" && req.body.message_id
          ? req.body.message_id
          : null;
      if (messageId) {
        const message = db
          .prepare("SELECT from_user_id FROM chat_messages WHERE id = ? AND chat_id = ?")
          .get(messageId, req.params.id) as { from_user_id: string } | undefined;
        if (!message) return reply.code(404).send({ error: "Сообщение не найдено" });
        const chat = db.prepare("SELECT created_by FROM chats WHERE id = ?").get(req.params.id) as
          | { created_by: string }
          | undefined;
        if (chat?.created_by !== req.userId && message.from_user_id !== req.userId)
          return reply.code(403).send({ error: "закрепить чужое сообщение может создатель" });
      }
      db.prepare("UPDATE chats SET pinned_message_id = ? WHERE id = ?").run(
        messageId,
        req.params.id,
      );
      return { chat: chatRow(req.params.id) };
    },
  );

  // Отметить чат прочитанным (участник). По этой отметке список считает
  // бейдж непрочитанных; экран комнаты зовёт её при открытии и когда в
  // открытом чате появляется чужое сообщение (владелец 21.09.2026,
  // LOCK-195). Идемпотентно.
  app.post<{ Params: { id: string } }>(
    "/api/threads/:id/read",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isMember(req.params.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      db.prepare(
        `UPDATE chat_members SET last_read_at = datetime('now')
          WHERE chat_id = ? AND member_id = ?`,
      ).run(req.params.id, req.userId);
      return { ok: true };
    },
  );

  // Прочитать все чаты разом (кнопка «Прочитать всё» в списке). У владельца
  // строк в chat_members может не быть — поэтому INSERT ... ON CONFLICT.
  app.post(
    "/api/threads/read-all",
    { preHandler: authPre },
    async (req: any) => {
      db.prepare(
        `INSERT INTO chat_members (chat_id, member_id, last_read_at)
         SELECT c.id, ?, datetime('now') FROM chats c
         ON CONFLICT(chat_id, member_id) DO UPDATE SET last_read_at = datetime('now')`,
      ).run(req.userId);
      return { ok: true };
    },
  );

  // Залить файл ДО отправки сообщения в чат с ролями. Никакой
  // привязки к конкретному чату на этом шаге нет — точно как у
  // /api/chat/attachments: файл ложится «ничьим» (task_id NULL,
  // comment_id NULL, chat_message_id NULL) и ждёт POST
  // /api/threads/:id/messages с attachment_ids, который его подберёт.
  //
  // Маршрут свой, а не алиас старого: у новых чатов свой префикс
  // /api/threads/*, и тащить веб-клиент к чужому единственному числу
  // ради одного шага — лишняя сущность. Логика — байт-в-байт та же,
  // что у /api/chat/attachments (server/src/routes/chat.ts:850):
  // saveUploadedFile сам проверяет mime, размер и имя; сюда мы
  // передаём только INSERT, чтобы не дублировать валидации.
  app.post<{ Querystring: { name?: string } }>(
    "/api/threads/attachments",
    { preHandler: authPre },
    async (req: any, reply) => {
      try {
        const id = saveUploadedFile(
          {
            body: req.body,
            name: req.query?.name,
            mime: req.headers["content-type"],
          },
          (fields) =>
            db
              .prepare(
                `INSERT INTO attachments
                 (id, task_id, comment_id, chat_message_id, kind, user_id, file_name, mime, size, stored_name)
               VALUES (?, NULL, NULL, NULL, 'comment', ?, ?, ?, ?, ?)`,
              )
              .run(
                fields.id,
                req.userId,
                fields.fileName,
                fields.mime,
                fields.size,
                fields.storedName,
              ),
        );
        return reply.code(201).send({ attachment: attachmentRow(id) });
      } catch (e) {
        if (e instanceof UploadRejected)
          return reply.code(e.status).send({ error: e.message });
        throw e;
      }
    },
  );

  // Идущие сейчас ходы ролей в чате — снимок живого хода (текст, шаги) для
  // того, кто открыл чат посреди ответа или переподключился. Дальше
  // обновления идут событием chats:live.
  app.get<{ Params: { id: string } }>(
    "/api/threads/:id/live",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isMember(req.params.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      return { turns: liveTurnsOfChat(req.params.id).map(liveTurnForClient) };
    },
  );

// ── Постраничная выдача сообщений (31.10.2026) ─────────────────────────────
//
// Курсор — это `sequence` (rowid таблицы сообщений): он глобальный и
// монотонный, поэтому по нему выборку можно продолжать однозначно.

/** Курсор из query: целое неотрицательное число или ничего. */
function parseCursorParam(raw: unknown, name: string): { value: number | null } | { error: string } {
  if (raw === undefined || raw === null || raw === "") return { value: null };
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    return { error: `Параметр ${name} должен быть целым неотрицательным числом` };
  }
  return { value };
}

/** Размер страницы: 1..200. Не задан — вся история (старое поведение). */
function parseLimitParam(raw: unknown): { value: number | null } | { error: string } {
  if (raw === undefined || raw === null || raw === "") return { value: null };
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 200) {
    return { error: "Параметр limit должен быть от 1 до 200" };
  }
  return { value };
}

  // История сообщений чата (по возрастанию времени).
  //
  // Постраничная выдача (31.10.2026, LOCK-LOCAL-DB-SYNC-20261031): телефон
  // держит локальную копию переписки и спрашивает только НОВОЕ сообщение
  // (`after` = курсор, `sequence` = rowid таблицы сообщений). Без этого
  // повторный вход в комнату стоил всю историю заново.
  //
  // Обратное направление — `before` — это прокрутка вверх: нужны сообщения
  // СТАРШЕ курсора.
  //
  // Итоговый контракт:
  //   • без параметров     — вся история, без усечения: старый клиент (веб,
  //                          телефон без локальной базы) не должен ничего
  //                          потерять, и первое открытие чата на телефоне
  //                          отдаёт переписку целиком;
  //   • ?after=<sequence>  — только новее курсора (догон после разрыва
  //                          связи, перезапуска, возврата в приложение);
  //   • ?before=<sequence> — предыдущая страница при прокрутке вверх;
  //   • ?limit=<1..200>    — размер страницы; без курсора — окно последних
  //                          N сообщений.
  //
  // Ответ несёт `has_more` («есть ещё в направлении запроса») и `cursor`
  // (rowid последнего сообщения страницы).
  app.get<{ Params: { id: string }; Querystring: { projection?: string; after?: string; before?: string; limit?: string; include_history?: string } }>(
    "/api/threads/:id/messages",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isMember(req.params.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });

      const after = parseCursorParam(req.query?.after, "after");
      if ("error" in after) return reply.code(400).send({ error: after.error });
      const before = parseCursorParam(req.query?.before, "before");
      if ("error" in before) return reply.code(400).send({ error: before.error });
      // Курсоры в разные стороны одновременно не имеют смысла: клиент не
      // может указать, в какую сторону продолжать.
      if (after.value !== null && before.value !== null)
        return reply.code(400).send({ error: "Параметры after и before нельзя использовать вместе" });
      const limit = parseLimitParam(req.query?.limit);
      if ("error" in limit) return reply.code(400).send({ error: limit.error });

      const conditions = ["m.chat_id = ?"];
      const params: any[] = [req.params.id];
      // «Новая сессия» чистит ленту (владелец 20.11.2026): телефону отдаём
      // сообщения с последней метки. В хранилище они остаются все, роль
      // находит их поиском по перепискам.
      let feedFloor = 0;
      const includeHistory = req.query?.include_history === "1" || req.query?.include_history === "true";
      if (!includeHistory) {
        feedFloor = (db.prepare(
          "SELECT COALESCE(MAX(rowid), 0) AS r FROM chat_messages WHERE chat_id = ? AND is_session_marker = 1",
        ).get(req.params.id) as { r: number }).r;
        if (feedFloor > 0) {
          conditions.push("m.rowid >= ?");
          params.push(feedFloor);
        }
      }
      if (after.value !== null) {
        conditions.push("m.rowid > ?");
        params.push(after.value);
      }
      if (before.value !== null) {
        conditions.push("m.rowid < ?");
        params.push(before.value);
      }
      const select = `SELECT m.*, m.rowid AS sequence, f.name as from_user_name, f.avatar_color as from_user_color,
                  f.avatar_url as from_user_avatar_url, f.initials as from_user_initials,
                  t.title as task_title
             FROM chat_messages m
             LEFT JOIN users f ON f.id = m.from_user_id
             LEFT JOIN tasks t ON t.id = m.task_id
            WHERE ${conditions.join(" AND ")}`;

      // Порядок — по rowid (`sequence`): он монотонен, не меняется и совпадает
      // с курсором клиента. `created_at` в сортировке не участвует: при
      // одинаковых метках времени страница по `created_at` могла бы
      // перескочить через сообщение, а курсор телефона — это rowid.
      let messages: any[];
      if (limit.value !== null && (before.value !== null || after.value === null)) {
        // Курсор «назад» — нужны сообщения, БЛИЖАЙШИЕ к нему, а не самые
        // старые; без курсора — окно последних N сообщений. Внутри порядок
        // обратный, наружу отдаём по возрастанию — порядок выдачи для
        // клиента не меняется.
        messages = db
          .prepare(
            `SELECT * FROM (${select} ORDER BY m.rowid DESC LIMIT ?)
              ORDER BY sequence ASC`,
          )
          .all(...params, limit.value) as any[];
      } else {
        messages = db
          .prepare(
            `${select} ORDER BY m.rowid ASC${limit.value !== null ? " LIMIT ?" : ""}`,
          )
          .all(...(limit.value !== null ? [...params, limit.value] : params)) as any[];
      }

      // «Есть ли ещё» — отдельным запросом по той же таблице с тем же
      // фильтром: лишние строки в выборку сообщений не тянутся.
      //
      // Граница берётся из СЫРЫХ строк выборки, а не из результата
      // `formatChatHistory`: та отфильтровывает «тихие» системные сообщения,
      // и последняя оставшаяся строка могла бы иметь не крайний sequence.
      let hasMore = false;
      if (messages.length > 0) {
        const firstSequence = Number(messages[0].sequence);
        const lastSequence = Number(messages[messages.length - 1].sequence);
        if (before.value !== null) {
          hasMore = Boolean(
            db
              .prepare("SELECT 1 FROM chat_messages m WHERE m.chat_id = ? AND m.rowid < ? AND m.rowid >= ? LIMIT 1")
              .get(req.params.id, firstSequence, feedFloor),
          );
        } else if (after.value !== null) {
          hasMore = Boolean(
            db
              .prepare("SELECT 1 FROM chat_messages m WHERE m.chat_id = ? AND m.rowid > ? LIMIT 1")
              .get(req.params.id, lastSequence),
          );
        } else if (limit.value !== null) {
          // Окно последних N: «есть ещё» — есть сообщения старше окна
          // (их клиент заберёт курсором `before`).
          hasMore = Boolean(
            db
              .prepare("SELECT 1 FROM chat_messages m WHERE m.chat_id = ? AND m.rowid < ? AND m.rowid >= ? LIMIT 1")
              .get(req.params.id, firstSequence, feedFloor),
          );
        }
      }

      // История всегда возвращает list-проекцию. В steps.items есть
      // названия, статусы и доступные отметки времени вызовов (MAK-311).
      // Аргументы и вывод загружаются отдельно при раскрытии шага.
      const formatted = formatChatHistory(messages, "list");
      // Курсор — до куда дочитали (rowid последнего сообщения страницы).
      // Клиент держит свой, но серверный помогает скриптам и ролям.
      const cursor = messages.length
        ? Number(messages[messages.length - 1].sequence) || 0
        : after.value ?? 0;
      return { messages: formatted, cursor, has_more: hasMore };
    },
  );

  // Тело одного шага (29.10.2026): вывод инструмента и аргументы вызова.
  //
  // В ленте их нет — они рисуются только в раскрытой шторке шага, а
  // присылать их в каждом сообщении означало разбирать на телефоне
  // megabytes, которые нужны одному шагу за раз. Владелец раскрыл шаг —
  // телефон спросил ровно этот шаг.
  app.get<{ Params: { id: string; messageId: string; stepId: string } }>(
    "/api/threads/:id/messages/:messageId/steps/:stepId",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isMember(req.params.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      const row = db
        .prepare("SELECT steps FROM chat_messages WHERE id=? AND chat_id=?")
        .get(req.params.messageId, req.params.id) as { steps: string | null } | undefined;
      if (!row?.steps) {
        const live = liveStepOfChat(req.params.id,req.params.messageId,req.params.stepId);
        return live ? {step:live} : reply.code(404).send({error:"Шаг не найден"});
      }
      let parsed: any;
      try {
        parsed = JSON.parse(row.steps);
      } catch {
        return reply.code(404).send({ error: "Шаг не найден" });
      }
      const item = (parsed?.items ?? []).find(
        (it: any) => it && typeof it === "object" && String(it.id ?? "") === req.params.stepId,
      );
      if (!item) return reply.code(404).send({ error: "Шаг не найден" });
      return { step: item };
    },
  );

  app.post<{Params:{id:string;messageId:string};Body:{emoji?:unknown}}>(
    "/api/threads/:id/messages/:messageId/reaction", {preHandler:authPre}, async (req:any,reply) => {
      if(!isMember(req.params.id,req.userId)) return reply.code(404).send({error:"Чат не найден"});
      const message=db.prepare("SELECT id FROM chat_messages WHERE id=? AND chat_id=?").get(req.params.messageId,req.params.id);
      if(!message) return reply.code(404).send({error:"Сообщение не найдено"});
      const emoji=req.body?.emoji;
      if(emoji!==null && !["👍","❤️","🎉","🤔","👎"].includes(emoji)) return reply.code(400).send({error:"Неизвестная реакция"});
      if(emoji===null) db.prepare("DELETE FROM chat_message_reactions WHERE message_id=? AND user_id=?").run(req.params.messageId,req.userId);
      else db.prepare("INSERT INTO chat_message_reactions(message_id,user_id,emoji) VALUES(?,?,?) ON CONFLICT(message_id,user_id) DO UPDATE SET emoji=excluded.emoji").run(req.params.messageId,req.userId,emoji);
      return {message:loadChatMessage(req.params.messageId)};
    });

  // Отметка пункта checklist-виджета (карточка 21842242, владелец 19.10.2026:
  // «Отметки в виджете checklist должны доезжать до роли»). Устроено как
  // реакция на сообщение: клиент шлёт widget_key (id блока или его номер),
  // item_key (id пункта или его номер) и done. Сервер сверяет, что пункт
  // действительно есть в тексте сообщения, и кладёт строку в
  // chat_checklist_items — оттуда её читает роль (taskflow_checklist_state)
  // и видит клиент в истории сообщений (поле checklist_state).
  app.post<{Params:{id:string;messageId:string};Body:{widget_key?:unknown;item_key?:unknown;item_index?:unknown;done?:unknown}}>(
    "/api/threads/:id/messages/:messageId/checklist", {preHandler:authPre}, async (req:any,reply)=> {
      if(!isMember(req.params.id,req.userId)) return reply.code(404).send({error:"Чат не найден"});
      const message=db.prepare("SELECT id,text FROM chat_messages WHERE id=? AND chat_id=?").get(req.params.messageId,req.params.id) as {id:string;text:string}|undefined;
      if(!message) return reply.code(404).send({error:"Сообщение не найдено"});
      const done=req.body?.done;
      if(typeof done!=="boolean") return reply.code(400).send({error:"Нужно done: true или false"});
      const widgetKey=String(req.body?.widget_key??"0").trim()||"0";
      const itemKey=String(req.body?.item_key??req.body?.item_index??"").trim();
      if(!itemKey) return reply.code(400).send({error:"Нужен item_key (id пункта) или item_index (номер пункта)"});
      let planSync:any={matched:false};
      try{
        // Один акт: пункт плана роли сдаётся тем же действием, что и галочка; отказ сдачи отменяет отметку.
        const target=resolveChecklistItem(message.text,widgetKey,itemKey);
        planSync=syncChecklistMarkWithPlan({chatId:req.params.id,itemKey:target.key,label:target.label,done,userId:req.userId});
        setChecklistItem({messageId:message.id,text:message.text,widgetKey,itemKey,done,userId:req.userId});
      }catch(error){
        if(error instanceof ChecklistItemError) return reply.code(400).send({error:error.message});
        if(error instanceof ChatItemSubmitError) return reply.code(error.rejection.status).send({error:error.rejection.message,code:error.rejection.code,...(error.rejection.extra??{})});
        throw error;
      }
      if(planSync.matched&&planSync.result) broadcastToUsers(memberIds(req.params.id).concat(ownerIdsForChat(req.params.id)),{type:"chat:work_plan",chat_id:req.params.id,plan:planSync.result.view});
      return {checklist_state:checklistStateOfMessage(message.id),message:loadChatMessage(message.id),...(planSync.matched?{plan_item:{role_id:planSync.role_id,item_id:planSync.item_id,submitted:!!planSync.result}}:{})};
    });

  // Состояние отметок чата — то же, что видит роль, для клиента и отладки.
  app.get<{Params:{id:string};Querystring:{only_done?:string}}>(
    "/api/threads/:id/checklist", {preHandler:authPre}, async (req:any,reply)=> {
      if(!isMember(req.params.id,req.userId)) return reply.code(404).send({error:"Чат не найден"});
      const onlyDone=req.query?.only_done==="1"||req.query?.only_done==="true";
      const checklists=checklistStateOfChat(req.params.id);
      return {checklists:onlyDone
        ? checklists.map(m=>({...m,widgets:m.widgets.map(w=>({...w,items:w.items.filter(i=>i.done)}))})).filter(m=>m.widgets.some(w=>w.items.length))
        : checklists};
    });

  // Сообщение в чат. Логика:
  //   1. Сохранить сообщение от пользователя.
  //   2. Определить роль-адресата (@role в тексте, иначе «Авто» через
  //      pickRoleForChat; null = никому, просто кладём сообщение в ленту).
  //   3. Если роль определена: проверить, что участник role_<role> есть в
  //      чате; поставить в очередь на (chat_id, role_id) задачу
  //      deliverAgentReply — она поднимет/продолжит живую сессию Пи через
  //      startChatRun, ответ положит в chat_messages от имени role_<role>
  //      и разошлёт chat:new.
  //
  // Шаг 2 и шаг 3 НЕ блокируют ответ пользователю: мы возвращаем исходное
  // сообщение сразу, а ответ роли придёт отдельным событием chat:new
  // (broadcast внутри try/catch не роняет запрос, даже если Пи упал —
  // пользовательский текст уже в ленте и не потеряется).
  // Панель чата: актуальное окно контекста живой сессии и команды роли
  // (карточка e11eae7a, пункты 4 и 5). Список команд НИЧЕГО не выполняет:
  // это только то, что у роли реально есть.
  app.get<{ Params: { id: string }; Querystring: { role_id?: string } }>(
    "/api/threads/:id/controls",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      if (!isMember(chatId, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
      const roleId = String(req.query?.role_id ?? "").trim();
      if (!roleId) return reply.code(400).send({ error: "Нужен role_id участника чата" });
      if (!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(chatId, roleId))
        return reply.code(404).send({ error: "Участник чата не найден" });
      const role = roleFromUserId(roleId);
      if (!role) return reply.code(400).send({ error: "Участник не является ролью" });
      const executionMode = effectiveExecutionMode(chatId);
      let context = readChatContext(chatId, roleId);
      // Другие внешние агенты не дают замер окна; для штатного Гермеса он уже взят из его статуса.
      if (externalRuntime(role) && !hermesPilotEnabled(chatId,role)) context = { ...context, status: "unavailable" };
      const commands = await listChatCommands({ role, executionMode, mode: chatWorkMode(chatId), chatId });
      return { context, commands };
    },
  );


  app.get<{ Params: { id: string }; Querystring: { role_id?: string } }>(
    "/api/threads/:id/context-assembly",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      if (!isMember(chatId, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
      const roleId = String(req.query?.role_id ?? "").trim();
      if (!roleId) return reply.code(400).send({ error: "Нужен role_id участника чата" });
      if (!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(chatId, roleId))
        return reply.code(404).send({ error: "Участник чата не найден" });
      return loadChatContextAssembly(chatId, roleId);
    },
  );

  app.get<{ Params: { id: string } }>("/api/threads/:id/live-activity", { preHandler: authPre }, async (req: any, reply) => {
    if (!isMember(req.params.id, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
    const chat = db.prepare("SELECT title FROM chats WHERE id=?").get(req.params.id) as { title: string | null } | undefined;
    const members = db.prepare("SELECT u.name FROM chat_members m JOIN users u ON u.id=m.member_id WHERE m.chat_id=? AND m.member_id<>? ORDER BY m.rowid").all(req.params.id, req.userId) as Array<{ name: string }>;
    const title = chat?.title?.trim() || members.map(m => m.name?.trim()).filter(Boolean).join(", ") || "Чат";
    const composer = composerStatus(req.params.id);
    let turns = liveTurnsOfChat(req.params.id);
    if (!turns.length) turns = composer.running.filter(r => r.state === "working").flatMap(r => liveTurnsOfChat(r.chat_id));
    return { activity: roomActivity(title, turns, composer, chatPlanTree(req.params.id).flat),
      ...(req.query?.include_v1 === "1" ? { messages_v1: liveV1MessagesOfChat(req.params.id) } : {}) };
  });

  // Отложенные сообщения и запуски роли из этого чата (под полем ввода).
  app.get<{ Params: { id: string } }>("/api/threads/:id/composer-status", { preHandler: authPre }, async (req: any, reply) => {
    if (!isMember(req.params.id, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
    const status = composerStatus(req.params.id);
    return isOwner(req.userId) && !isRoleAuthor(req.userId)
      ? {...status, question_state:composerQuestionState(req.params.id)}
      : status;
  });

  // «Отправить сейчас»: вставить отложенное в текущий ход; хода нет — обычным порядком.
  app.post<{ Params: { id: string; messageId: string } }>("/api/threads/:id/queued/:messageId/send-now", { preHandler: authPre }, async (req: any, reply) => {
    const row = queuedRowFor(req, reply);
    if (!row) return reply;
    const ok = await sendQueued(row, true);
    if (!ok) return reply.code(409).send({ error: "Сообщение не удалось отправить", ...composerStatus(req.params.id) });
    return composerStatus(req.params.id);
  });

  // «Убрать»: отложенное не доставляется роли и в ленте не появляется.
  app.delete<{ Params: { id: string; messageId: string } }>("/api/threads/:id/queued/:messageId", { preHandler: authPre }, async (req: any, reply) => {
    const row = queuedRowFor(req, reply);
    if (!row) return reply;
    takeQueued(row.chat_id, row.message_id);
    emitComposerStatus(row.chat_id);
    return composerStatus(req.params.id);
  });

  app.post<{
    Params: { id: string };
    Body: { execution_mode?: unknown; text?: string; attachment_ids?: string[]; task_id?: string; kind?: string; reply_to_message_id?: string; subtask_id?: string; recipient_subtask_id?: string; work_mode?: ChatWorkMode; model?: string };
  }>(
    "/api/threads/:id/messages",
    { preHandler: authPre },
    (req: any, reply) => postChatMessage(req, reply),
  );

  // Обращение владельца к роли (владелец 29.10.2026): владелец спрашивает
  // роль, которой нет в этом чате. Вопрос уходит в КОМНАТУ РОЛИ (личная
  // переписка владельца с ней — там у роли свой контекст), а в чате
  // владельца появляется карточка «Владелец → Лайф-тестировщик» с тем же
  // жизненным циклом, что у обращения роль→роль: статус, ответ роли в
  // карточке, кнопка «Остановить обращение».
  //
  // Механика ровно та, что заведена для ролей: исток обращения
  // (coordination_origin) + строка очереди доставки + deliverAgentReply,
  // который закрывает карточку ответом. Отдельная ветка маршрута: обычный
  // путь сообщений не трогаем — там владелец просто пишет в общий чат, и
  // роль отвечает там же.
  app.post<{ Params: { id: string }; Body: { role?: unknown; text?: unknown } }>(
    "/api/threads/:id/role-requests",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      if (!isMember(chatId, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
      if (!isOwner(req.userId))
        return reply.code(403).send({ error: "Обращаться к роли может владелец" });
      const role = String(req.body?.role ?? "").trim();
      const text = String(req.body?.text ?? "").trim();
      if (!role) return reply.code(400).send({ error: "Нужна роль" });
      if (!text) return reply.code(400).send({ error: "Пустой вопрос" });
      if (!ROLE_NAMES.includes(role))
        return reply.code(400).send({ error: `Неизвестная роль «${role}»` });
      const accountId = roleAccountId(role as RoleName);
      if (!accountId) return reply.code(400).send({ error: `У роли «${role}» нет учётки` });
      // Комната роли — личная переписка с ней. Роль работает в своём
      // контексте, лента владельца не засоряется.
      const roomId = ensurePersonalRoom(accountId);
      if (!roomId && archivedPersonalRoomId(accountId))
        return reply.code(409).send({ error: "Личная комната роли в архиве. Сначала верните её из архива." });
      if (!roomId)
        return reply.code(500).send({ error: "Не удалось открыть комнату роли" });
      // Вопрос остаётся в чате владельца — отсюда и карточка обращения
      // («кто кого позвал»), и исходный разговор не рвётся.
      const questionId = uid();
      db.prepare(
        "INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,'chat',?)",
      ).run(questionId, req.userId, text, chatId);
      // Исток: вопрос пришёл из этого чата — карточка обращения живёт тут.
      registerCoordinationOriginSelf(questionId, req.userId);
      // Копия вопроса — в комнате роли: там её читает роль, там отвечает,
      // и владелец, открыв личку роли, видит, что именно ей спросили.
      const copyId = uid();
      db.prepare(
        "INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,reply_to_message_id) VALUES(?,?,?,'chat',?,?)",
      ).run(copyId, req.userId, text, roomId, questionId);
      // Доставка роли: строка очереди (переживает перезапуск) + запуск хода.
      const deliveryId = `owner-request:${questionId}`;
      const durable = recordDurableDelivery({
        chatId: roomId,
        roleId: accountId,
        deliveryId,
        // Триггер — вопрос в чате владельца: по нему заводится карточка
        // (сообщение пересекает сессии: чат владельца → комната роли).
        messageId: questionId,
        payload: { triggerMessageId: questionId, text, hop: 0, mode: "work" },
      });
      if (!durable.created)
        return reply.code(409).send({ error: "Обращение уже создано" });
      // Ход роли идёт в фоне: запрос владельца не ждёт ответа.
      // queueRowId — id строки очереди (durable.id), не delivery_id.
      void recoverAgentDelivery({
        chatId: roomId,
        roleId: accountId,
        queueRowId: durable.id,
      }).catch((error) =>
        console.warn("[chats] обращение владельца к роли не поехало:", error),
      );
      return { chat_id: chatId, question_id: questionId, room_chat_id: roomId, role };
    },
  );

  // Ответ владельца на уточнение роли (26.10.2026). Один POST: сервер
  // сохраняет ответ, кладёт его в чат обычным сообщением владельца и
  // поднимает новый ход роли — работа продолжается с места остановки.
  // Ответ клиенту — {message} в формате сообщения чата (RoleChatMessageEnvelope).
  app.post<{
    Params: { id: string; questionId: string };
    Body: { answers?: unknown; note?: unknown };
  }>(
    "/api/threads/:id/questions/:questionId/answer",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      if (!isMember(chatId, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      // Отвечает владелец-человек. Учётка Помощника владельца (u-secretary)
      // в access.ts считается владельцем для прав, но вопрос задаёт она же —
      // отвечать за него не должна.
      const отправитель = db.prepare("SELECT role, type FROM users WHERE id = ?").get(req.userId) as
        | { role: string; type: string }
        | undefined;
      if (!отправитель || отправитель.role !== "owner" || отправитель.type !== "human")
        return reply.code(403).send({ error: "Отвечать на вопрос может владелец" });
      const вопрос = questionById(String(req.params.questionId));
      if (!вопрос || вопрос.chat_id !== chatId)
        return reply.code(404).send({ error: "Вопрос не найден", code: "question_not_found" });
      if (вопрос.status !== "open")
        return reply.code(400).send({ error: "Вопрос уже отвечен", code: "question_closed" });
      const payload = payloadOf(вопрос);
      let answer: AnswerPayload;
      try {
        answer = validateAnswerPayload(payload, req.body?.answers, req.body?.note);
      } catch (error) {
        if (error instanceof QuestionValidationError)
          return reply.code(400).send({ error: error.message, code: error.code });
        throw error;
      }
      if(isT3Approval(вопрос)){
        const forwarded=await forwardT3Approval(вопрос,answer,req.userId);
        if(!forwarded.ok)return reply.code(409).send({error:forwarded.error,code:"t3_approval_not_resolved"});
        const result=(()=>{
          try{return closeOwnerOperation(вопрос.id,chatId,req.userId,answer,renderAnswerText(payload,answer));}
          finally{forwarded.notifyAnswered();}
        })();
        if(!result)return reply.code(409).send({error:"Вопрос уже закрыт",code:"question_closed"});
        return {...result,resumed:true};
      }
      const hermesApproval=isHermesApproval(вопрос);
      let notifyHermesAnswered:(()=>void)|undefined;
      if(hermesApproval){
        if(!isOwner(req.userId)||isRoleAuthor(req.userId))return reply.code(403).send({error:"Разрешение может дать только владелец"});
        const forwarded=await forwardHermesApproval(вопрос,answer);
        if(!forwarded.ok)return reply.code(409).send({error:forwarded.error,code:"hermes_approval_not_resolved"});
        notifyHermesAnswered=forwarded.notifyAnswered;
      }
      const текст = renderAnswerText(payload, answer);
      if(payload.ownerOperation===true && payload.presentation==="composer" && !hermesApproval){
        const result=closeOwnerOperation(вопрос.id,chatId,req.userId,answer,текст);
        if(!result)return reply.code(400).send({error:"Вопрос уже отвечен",code:"question_closed"});
        return result;
      }
      const id = uid();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, reply_to_message_id)
           VALUES (?, ?, ?, 'chat', ?, ?)`,
        ).run(id, req.userId, текст, chatId, questionReplyMessageId(вопрос));
        answerQuestionRow(вопрос.id, answer);
        linkScopeAnswerMessage(вопрос.id,id);
        db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(chatId);
      })();
      goalQuestionAnswered(chatId, вопрос.id);
      try { foldQuestionWidget(вопрос.id); } catch (error) { console.warn("[chats] виджет вопроса не свёрнут:", error); }
      broadcastToUsers(memberIds(chatId), { type: "chat:new", message: loadChatMessage(id) });
      if(hermesApproval){notifyHermesAnswered?.();return {message:loadChatMessage(id),resumed:true};}
      const folder = await answerFolderSearch(вопрос,req.userId,answer,id);
      if (folder.handled) {
        if(folder.messageId)broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(folder.messageId)});
        return {message:loadChatMessage(id),resumed:false};
      }
      if (await maybeAnswerVisor(String(req.params.questionId), answer)) {
        return { message: loadChatMessage(id), resumed: false };
      }
      // Ход роли стоит на паузе на этом вопросе — ответ уходит в него, и роль
      // продолжает с того же вызова инструмента (27.10.2026).
      if (deliverAnswer(вопрос.id, answer)) return { message: loadChatMessage(id), resumed: true };
      if (holdsClarifiedTurn(вопрос,answer)) return { message:loadChatMessage(id), resumed:false };
      // Никто не ждёт: поднимаем новый ход роли на ответ.
      try {
        await dispatchRoleReplies({
          chatId,
          messageId: id,
          fromUserId: req.userId,
          text: текст,
          hop: 0,
          mode: "work",
        });
      } catch (error) {
        console.warn(
          `[chats] ответ на вопрос не поднял ход роли chat=${chatId}:`,
          error instanceof Error ? error.message : error,
        );
      }
      return { message: loadChatMessage(id), resumed: false };
    },
  );

  // Ответ по номеру вопроса, без чата (владелец 13.11.2026: «сверка идёт по
  // таблице: изменилась запись — сервер реагирует»). Вопрос — запись в
  // chat_questions; чат лишь одно из мест показа. Есть чат — ответ ложится
  // туда сообщением; ждёт ход роли — получает ответ; иначе в чате поднимается
  // новый ход, а без чата ответ просто записан.
  app.post<{ Params: { questionId: string }; Body: { answers?: unknown; note?: unknown } }>(
    "/api/questions/:questionId/answer",
    { preHandler: authPre },
    async (req: any, reply) => {
      const отправитель = db.prepare("SELECT role, type FROM users WHERE id = ?").get(req.userId) as { role: string; type:string } | undefined;
      if (!отправитель || отправитель.role !== "owner" || отправитель.type !== "human")
        return reply.code(403).send({ error: "Отвечать на вопрос может владелец" });
      const вопрос = questionById(String(req.params.questionId));
      if (!вопрос) return reply.code(404).send({ error: "Вопрос не найден", code: "question_not_found" });
      if (вопрос.status !== "open") return reply.code(400).send({ error: "Вопрос уже отвечен", code: "question_closed" });
      const payload = payloadOf(вопрос);
      let answer: AnswerPayload;
      try {
        answer = validateAnswerPayload(payload, req.body?.answers, req.body?.note);
      } catch (error) {
        if (error instanceof QuestionValidationError) return reply.code(400).send({ error: error.message, code: error.code });
        throw error;
      }
      const chatId = вопрос.chat_id || "";
      if(isT3Approval(вопрос)){
        const forwarded=await forwardT3Approval(вопрос,answer,req.userId);
        if(!forwarded.ok)return reply.code(409).send({error:forwarded.error,code:"t3_approval_not_resolved"});
        const result=(()=>{
          try{return closeOwnerOperation(вопрос.id,chatId,req.userId,answer,renderAnswerText(payload,answer));}
          finally{forwarded.notifyAnswered();}
        })();
        if(!result)return reply.code(409).send({error:"Вопрос уже закрыт",code:"question_closed"});
        return {resumed:true,chat_id:chatId};
      }
      const hermesApproval=isHermesApproval(вопрос);
      let notifyHermesAnswered:(()=>void)|undefined;
      if(hermesApproval){
        if(!isOwner(req.userId)||isRoleAuthor(req.userId))return reply.code(403).send({error:"Разрешение может дать только владелец"});
        const forwarded=await forwardHermesApproval(вопрос,answer);
        if(!forwarded.ok)return reply.code(409).send({error:forwarded.error,code:"hermes_approval_not_resolved"});
        notifyHermesAnswered=forwarded.notifyAnswered;
      }
      const текст = renderAnswerText(payload, answer);
      if(chatId && payload.ownerOperation===true && payload.presentation==="composer" && !hermesApproval){
        const result=closeOwnerOperation(вопрос.id,chatId,req.userId,answer,текст);
        if(!result)return reply.code(400).send({error:"Вопрос уже отвечен",code:"question_closed"});
        return {resumed:result.resumed,chat_id:chatId};
      }
      const id = uid();
      let closed = false;
      db.transaction(() => {
        closed = answerQuestionRowIfOpen(вопрос.id, answer);
        if (!closed || !chatId) return;
        linkScopeAnswerMessage(вопрос.id,id);
        db.prepare(
          `INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, reply_to_message_id)
           VALUES (?, ?, ?, 'chat', ?, ?)`,
        ).run(id, req.userId, текст, chatId, questionReplyMessageId(вопрос));
        db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(chatId);
      })();
      if (!closed) return reply.code(400).send({ error: "Вопрос уже отвечен", code: "question_closed" });
      if (resumeFactoryRunWithAnswer(вопрос.id, answer, текст, req.userId)) {
        return { resumed: true, chat_id: chatId || null };
      }
      if (chatId) goalQuestionAnswered(chatId, вопрос.id);
      if (chatId) broadcastToUsers(memberIds(chatId), { type: "chat:new", message: loadChatMessage(id) });
      if(hermesApproval){notifyHermesAnswered?.();return {resumed:true,chat_id:chatId||null};}
      const folder = await answerFolderSearch(вопрос,req.userId,answer,id);
      if (folder.handled) {
        if(folder.messageId)broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(folder.messageId)});
        return {resumed:false,chat_id:chatId||null};
      }
      if (await maybeAnswerVisor(вопрос.id, answer)) return { resumed: false, chat_id: chatId || null };
      if (deliverAnswer(вопрос.id, answer)) return { resumed: true, chat_id: chatId || null };
      if (holdsClarifiedTurn(вопрос,answer)) return { resumed:false, chat_id:chatId||null };
      if (chatId) {
        try {
          await dispatchRoleReplies({ chatId, messageId: id, fromUserId: req.userId, text: текст, hop: 0, mode: "work" });
        } catch (error) {
          console.warn(`[questions] ответ не поднял ход роли chat=${chatId}:`, error instanceof Error ? error.message : error);
        }
      }
      return { resumed: false, chat_id: chatId || null };
    },
  );

  // Удалить сообщения чата. Два режима, оба входят из меню «…» комнаты
  // (владелец 21.09.2026: «нажать троеточие и либо удалить все, либо выбрать
  // отдельные сообщения и потом удалить их»):
  //   • без `ids` — очистить чат целиком, только создатель;
  //   • с `ids` — удалить выбранные. Создателю можно любые, остальным — только
  //     свои. Если в выборке есть чужое, не удаляем НИЧЕГО и отвечаем 403:
  //     молчаливое частичное удаление хуже отказа — человек не поймёт, почему
  //     часть выбранного осталась.
  //
  // Вложения отвязываются, чтобы не висели на удалённых строках; сами файлы на
  // диске не трогаем — чистка осиротевших файлов отдельная и общая для всех
  // вложений.
  //
  // `updated_at` чата пересчитывается по самому свежему из ОСТАВШИХСЯ
  // сообщений: список чатов сортируется и показывает превью по нему, и без
  // пересчёта удаление последнего сообщения оставляло бы в строке списка то,
  // чего в чате уже нет.
  // Withdrawal differs from administrative history deletion.
  app.post<{Params:{id:string;messageId:string}}>("/api/threads/:id/messages/:messageId/withdraw", {preHandler:authPre}, async(req:any,reply)=>{
    const chatId=req.params.id, messageId=req.params.messageId;
    if(!isMember(chatId,req.userId))return reply.code(404).send({error:"Чат не найден"});
    const message=db.prepare("SELECT from_user_id FROM chat_messages WHERE chat_id=? AND id=?").get(chatId,messageId) as {from_user_id:string}|undefined;
    if(!message)return reply.code(404).send({error:"Сообщение не найдено"});
    if(message.from_user_id!==req.userId)return reply.code(403).send({error:"Убрать можно только своё сообщение"});
    const removed=db.transaction(()=>{
      if(!canWithdrawChatMessage(chatId,messageId))return false;
      // No await between recheck, fencing pending deliveries and removal.
      db.prepare("UPDATE chat_message_queue SET status='superseded',finished_at=datetime('now'),updated_at=datetime('now') WHERE chat_id=? AND message_id=? AND status='pending'").run(chatId,messageId);
      db.prepare("UPDATE attachments SET chat_message_id=NULL WHERE chat_message_id=?").run(messageId);
      db.prepare("DELETE FROM chat_messages WHERE chat_id=? AND id=?").run(chatId,messageId);
      db.prepare("UPDATE chats SET updated_at=COALESCE((SELECT created_at FROM chat_messages WHERE chat_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1),updated_at) WHERE id=?").run(chatId,chatId);
      return true;
    })();
    if(!removed)return reply.code(409).send({error:"Роль уже взяла сообщение в работу. Убрать его нельзя."});
    broadcastToUsers(memberIds(chatId),{type:"chat:withdrawn",chat_id:chatId,message_id:messageId});
    return {ok:true};
  });

  // «Записать как навык» под ответом роли (владелец 19.11.2026): кнопка живёт
  // на turn_review.skill_candidate. Ход оформления запускается в фоне, ответ
  // сразу 202 — владелец не должен ждать роли. Повтор на то же сообщение и
  // сообщение без разбора — 409, не владелец — 403.
  app.post<{Params:{chatId:string;messageId:string}}>("/api/threads/:chatId/messages/:messageId/save-skill", {preHandler:authPre}, async(req:any,reply)=>{
    const chatId=req.params.chatId, messageId=req.params.messageId;
    if(!isOwner(req.userId))return reply.code(403).send({error:"Записать навык может только владелец"});
    if(!isMember(chatId,req.userId))return reply.code(404).send({error:"Чат не найден"});
    const message=db.prepare("SELECT from_user_id,turn_review FROM chat_messages WHERE chat_id=? AND id=?").get(chatId,messageId) as {from_user_id:string;turn_review:string|null}|undefined;
    if(!message)return reply.code(404).send({error:"Сообщение не найдено"});
    const role=roleFromUserId(message.from_user_id);
    if(!role)return reply.code(409).send({error:"Это не ответ роли — записывать нечего"});
    const review=readTurnReview(message.turn_review);
    if(!review)return reply.code(409).send({error:"У этого хода нет разбора — записывать нечего"});
    if(review.skill_saved||skillReviewPending.has(messageId))
      return reply.code(409).send({error:"Навык из этого хода уже записан"});
    // Просьба владельца ложится в ленту обычным сообщением: в истории видно,
    // откуда взялся навык, и роль отвечает на неё как на любой другой запрос.
    const roleName=(db.prepare("SELECT name FROM users WHERE role_key=?").get(role) as {name?:string}|undefined)?.name??role;
    const requestId=uid();
    const requested=`@${roleName} Запиши этот ход как навык: разбери, что сработало, где были тупики и как их обходить, и оформи навык в своей папке навыков. В конце назови имя навыка.`;
    db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,reply_to_message_id) VALUES(?,?,?,'chat',?,?)").run(requestId,req.userId,requested,chatId,messageId);
    db.prepare("UPDATE chats SET updated_at=datetime('now') WHERE id=?").run(chatId);
    broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(requestId)});
    skillReviewPending.add(messageId);
    const run=skillReviewRunner??defaultSkillReviewRunner;
    void run({chatId,role,triggerMessageId:requestId,sourceMessageId:messageId,sourceReview:review})
      .catch((error)=>{console.warn("[turn-review] навык не записан:",error instanceof Error?error.message:error);})
      .finally(()=>{skillReviewPending.delete(messageId);});
    return reply.code(202).send({ok:true});
  });

  /** Пишет ли это сообщение роль (в чате роль говорит от своей учётки). */
  const isRoleShot = (fromUserId: string): boolean =>
    fromUserId === "u-secretary" || fromUserId.startsWith("role_");

  app.delete<{ Params: { id: string }; Querystring: { ids?: string } }>(
    "/api/threads/:id/messages",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isMember(req.params.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });

      const ids = String(req.query?.ids ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const chat = db
        .prepare("SELECT created_by FROM chats WHERE id = ?")
        .get(req.params.id) as { created_by: string } | undefined;
      const isCreator = chat?.created_by === req.userId;

      let targets: Array<{
        id: string;
        from_user_id: string;
        text: string;
        reply_to_message_id: string | null;
      }>;
      if (ids.length === 0) {
        if (!isCreator)
          return reply.code(403).send({ error: "очистить чат может создатель" });
        targets = db
          .prepare(
            "SELECT id, from_user_id, text, reply_to_message_id FROM chat_messages WHERE chat_id = ?",
          )
          .all(req.params.id) as Array<{
          id: string;
          from_user_id: string;
          text: string;
          reply_to_message_id: string | null;
        }>;
      } else {
        const placeholders = ids.map(() => "?").join(",");
        targets = db
          .prepare(
            `SELECT id, from_user_id, text, reply_to_message_id FROM chat_messages
              WHERE chat_id = ? AND id IN (${placeholders})`,
          )
          .all(req.params.id, ...ids) as Array<{
          id: string;
          from_user_id: string;
          text: string;
          reply_to_message_id: string | null;
        }>;
        if (targets.length !== ids.length)
          return reply.code(404).send({ error: "часть сообщений не найдена" });
        if (!isCreator && targets.some((m) => m.from_user_id !== req.userId))
          return reply.code(403).send({ error: "удалить можно свои сообщения" });
      }

      const remote=remoteThreadState()?.placement(req.params.id);
      const remoteRole=remote?roleAccountId("secretary"):null;
      if(remote&&targets.length){
        if(!remoteRole||!isRemoteThreadOwner(req.params.id,req.userId))
          return reply.code(403).send({error:"Контекст удалённого треда меняет владелец"});
        await stopRoomRuns(req.params.id,"owner_remote_context_delete",remoteRole);
      }
      const remove = db.prepare("DELETE FROM chat_messages WHERE id = ?");
      const detach = db.prepare(
        "UPDATE attachments SET chat_message_id = NULL WHERE chat_message_id = ?",
      );
      const txn = db.transaction(() => {
        for (const message of targets) {
          detach.run(message.id);
          remove.run(message.id);
        }
        if(remoteRole&&targets.length){
          // Do not invoke the local JSONL context editor on a Mac session.
          // Fence any racing queued turn, discard its old session reference,
          // and build the next model input from surviving chat messages only.
          const {generation}=bumpChatGeneration({chatId:req.params.id,roleId:remoteRole,reason:"owner_remote_context_delete"});
          fencePairDeliveries({chatId:req.params.id,roleId:remoteRole,generation});
          db.prepare("DELETE FROM chat_sessions WHERE chat_id=? AND role_id=?").run(req.params.id,remoteRole);
          db.prepare("DELETE FROM chat_checkpoint_transfers WHERE root_chat_id=? AND role_id=?").run(rootChatIdOf(req.params.id),remoteRole);
        }
        db.prepare(
          `UPDATE chats SET updated_at = COALESCE(
             (SELECT created_at FROM chat_messages
               WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1),
             updated_at)
            WHERE id = ?`,
        ).run(req.params.id, req.params.id);
      });
      txn();
      if(remoteRole&&targets.length){
        await cancelChatRunsFor(req.params.id,remoteRole);
        resetChatContext(req.params.id,remoteRole);
        return {deleted:targets.length,remote_context_reset:true};
      }

      // Удалённый текст уходит и из контекста роли (владелец 19.11.2026):
      // журнал сессии append-only, правки `context_edit` пишет эта очередь.
      // Удаление в интерфейсе уже состоялось, поэтому не ждём: при занятой
      // роли правка откладывается до конца хода.
      void scheduleChatContextDeletion(
        req.params.id,
        ids.length === 0
          ? null
          : targets.map((message) => ({
              id: message.id,
              role: isRoleShot(message.from_user_id) ? ("role" as const) : ("owner" as const),
              // Ответ роли ищем не по тексту (короткое «да» нашлось бы в чужом
              // ответе), а по точному id сообщения-триггера — так его кладёт
              // сервер в промпт хода (ревью 19.11.2026).
              replyTo: message.reply_to_message_id ?? message.id,
            })),
      );

      return { deleted: targets.length };
    },
  );

  // Рабочие чек-листы ролей в чате (21.10.2026): полоска над полем ввода.
  // 25.10.2026 (карточка b504958a): клиент ничего не вычисляет сам — сервер
  // отдаёт представление плана с текущим пунктом и состоянием каждого пункта.
  app.get<{ Params: { id: string } }>("/api/threads/:id/work-plans", { preHandler: authPre }, async (req: any, reply) => {
    if (!isMember(req.params.id, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
    // Полоска показывает только живые планы: сданный целиком и закрытый
    // (в том числе закрытый стопом владельца) сюда не попадает — владелец
    // 11.11.2026: закрытые чек-листы не должны маячить мусором.
    const { flat, tree } = chatPlanTree(req.params.id);
    const visible = ownerVisiblePlan;
    return {
      // Прежнее поле: плоский список (к каждому плану добавлены parent_role_id, question_id, progress).
      // План из одного-двух пунктов владельцу не показываем (26.10.2026): роль ведёт его у себя.
      plans: flat.filter(visible),
      // Новое поле: план вызвавшей роли и внутри него children — планы вызванных ролей.
      plan_tree: tree.filter(visible),
    };
  });
  // Удалить чек-лист роли (владелец 06.11.2026: «по долгому нажатию удалял
  // чек-листы в чатах»). Только владелец: роль свой план ведёт инструментом.
  // Удаляется план роли и в самом чате, и в его ветках — как при новой сессии.
  app.delete<{ Params: { id: string; roleId: string } }>("/api/threads/:id/work-plans/:roleId", { preHandler: authPre }, async (req: any, reply) => {
    const chatId = req.params.id;
    if (!db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)) return reply.code(404).send({ error: "Чат не найден" });
    if (!isOwner(req.userId) || roleFromUserId(req.userId)) return reply.code(403).send({ error: "Удалить чек-лист может только владелец" });
    const roleId = req.params.roleId;
    clearChatWorkPlan(chatId, roleId);
    broadcastToUsers(memberIds(chatId).concat(ownerIdsForChat(chatId)), { type: "chat:work_plan", chat_id: chatId, plan: { chat_id: chatId, role_id: roleId, revision: 0, items: [] } });
    return { ok: true };
  });
  app.get<{ Params: { id: string } }>("/api/threads/:id/work-plan", { preHandler: authPre }, async (req: any, reply) => {
    if (!isMember(req.params.id, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
    return (
      chatPlanView(req.params.id, req.userId) ?? {
        chat_id: req.params.id,
        role_id: req.userId,
        revision: 0,
        status: "active",
        stop_reason: null,
        stopped_at: null,
        current_item_id: null,
        items: [],
      }
    );
  });
  // Пишет только сама роль — участник чата, и только свой план.
  app.put<{ Params: { id: string }; Body: { base_revision?: unknown; items?: unknown } }>("/api/threads/:id/work-plan", { preHandler: authPre }, async (req: any, reply) => {
    const chatId = req.params.id;
    if (!roleFromUserId(req.userId)) return reply.code(403).send({ error: "Чек-лист ведёт роль" });
    if (!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(chatId, req.userId))
      return reply.code(404).send({ error: "Чат не найден" });
    // Нативный инструмент передаёт исходное сообщение из серверного
    // контекста, а не из аргументов модели. Старый ход не вправе заменить
    // остановленный план новым и тем самым снять fence.
    const planMessageId = typeof req.body?.message_id === "string" ? req.body.message_id : undefined;
    if (planMessageId) {
      const delivery = chatDeliveryRow(chatId, req.userId, planMessageId);
      if (!delivery || !["picked", "done"].includes(delivery.status) || delivery.session_generation < currentChatGeneration(chatId, req.userId))
        return reply.code(409).send({code:"run_stale", error:"Запись плана из устаревшего хода отклонена"});
    }
    let items;
    try { items = validateWorkPlan(req.body?.items,roleFromUserId(req.userId)==="secretary"); }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : "Неверный план" }); }
    const base = Number(req.body?.base_revision ?? 0);
    // Сообщение-поручение план открывает сервер: им становится то, что роль
    // сейчас исполняет, а не то, что прислала модель.
    const source = chatDeliveryRow(chatId, req.userId, planMessageId)?.message_id ?? null;
    try {
      const plan = saveChatWorkPlan(chatId, req.userId, Number.isFinite(base) ? base : 0, items, { sourceMessageId: source, defer: req.body?.defer, useCurrentRevision: req.body?.base_revision === undefined });
      const view = chatPlanViewOf(plan);
      broadcastToUsers(memberIds(chatId).concat(ownerIdsForChat(chatId)), { type: "chat:work_plan", chat_id: chatId, plan: view });
      return view;
    } catch (error) {
      if (error instanceof ChatPlanWriteRejection) {
        const body = { error: error.message, code: error.code, ...error.extra };
        if (error.code === "revision_conflict")
          return reply.code(409).send({ ...body, error: `План обновлён: вызови taskflow_work_plan {} и используй revision из ответа. Текущая версия: ${chatPlanView(chatId, req.userId)?.revision ?? 0}`, current: chatPlanView(chatId, req.userId) });
        return reply.code(409).send({ ...body, current: chatPlanView(chatId, req.userId) });
      }
      if(error instanceof ChatItemSubmitError)return reply.code(error.rejection.status).send({
        error:error.rejection.message,code:error.rejection.code,...error.rejection.extra,
      });
      throw error;
    }
  });
  // Явная сдача текущего пункта (25.10.2026): сервер отмечает пункт и только
  // затем выдаёт следующий. Прямой переход через несданный пункт отвергается.
  app.post<{ Params: { id: string }; Body: { item_id?: unknown; result?: unknown; outcome?: unknown; block_type?: unknown; reason?: unknown; message_id?: unknown } }>(
    "/api/threads/:id/work-plan/submit",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      const roleKey = roleFromUserId(req.userId);
      if (!roleKey) return reply.code(403).send({ error: "Пункт сдаёт роль" });
      // role — сдача по плану вложенной роли вызвавшей её ролью (проверяет submitChatWorkItem).
      const targetRaw = typeof req.body?.role === "string" ? req.body.role.trim() : "";
      const targetId = targetRaw ? (targetRaw.startsWith("role_") ? targetRaw : roleUserIdOf(targetRaw)) : req.userId;
      if (!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(chatId, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      const itemId = typeof req.body?.item_id === "string" ? req.body.item_id.trim() : "";
      if (!itemId) return reply.code(400).send({ error: "item_id обязателен" });
      const rawOutcome=req.body?.outcome;
      if(rawOutcome!==undefined && !["done","blocked","cancelled"].includes(rawOutcome))
        return reply.code(400).send({error:"outcome: done | blocked | cancelled (для Помощника)"});
      const outcome = rawOutcome === "cancelled" ? "cancelled" : rawOutcome === "blocked" ? "blocked" : "done";
      let blockType = typeof req.body?.block_type === "string" ? req.body.block_type.trim() : null;
      if (blockType && !["dependency", "needs_input", "capability", "transient"].includes(blockType)) {
        if(roleKey==="secretary" && targetId===req.userId) blockType=null;
        else return reply.code(400).send({ error: "block_type: dependency | needs_input | capability | transient" });
      }
      const messageId = typeof req.body?.message_id === "string" && req.body.message_id ? req.body.message_id : undefined;
      try {
        const result = submitChatWorkItem({
          chatId,
          roleId: targetId,
          markedBy: targetId !== req.userId ? req.userId : null,
          itemId,
          result: typeof req.body?.result === "string" ? req.body.result : null,
          outcome,
          blockType: blockType as any,
          reason: typeof req.body?.reason === "string" ? req.body.reason : null,
          messageId,
        });
        broadcastToUsers(memberIds(chatId).concat(ownerIdsForChat(chatId)), { type: "chat:work_plan", chat_id: chatId, plan: result.view });
        return result;
      } catch (error) {
        if (error instanceof ChatItemSubmitError)
          return reply.code(error.rejection.status).send({
            error: roleKey==="secretary" && error.rejection.code==="item_unknown" && error.rejection.extra?.current_item_id
              ? `${error.rejection.message}. Если готов именно текущий пункт: taskflow_work_item_submit ${JSON.stringify({item_id:error.rejection.extra.current_item_id,result:"кратко опиши выполненное"})}; иначе taskflow_work_plan {} для списка ID.`
              : error.rejection.message,
            code: error.rejection.code,
            ...(error.rejection.extra ?? {}),
          });
        throw error;
      }
    },
  );
  // Оборвать ходы ролей в комнате: новое поколение сессии, старые доставки —
  // в superseded, живые ходы — отмена (то же, что делает «Стоп»).
  async function stopRoomRuns(chatId: string, reason: string, roleId?: string): Promise<number> {
    const roles = roleId
      ? [roleId]
      : (db.prepare(`SELECT m.member_id AS id FROM chat_members m JOIN users u ON u.id=m.member_id
          WHERE m.chat_id=? AND u.type='ai'`).all(chatId) as { id: string }[]).map((r) => r.id);
    let stopped = 0;
    for (const role of roles) {
      const { generation } = bumpChatGeneration({ chatId, roleId: role, reason });
      fencePairDeliveries({ chatId, roleId: role, generation });
      // Остановка не сбрасывает память: та же сессия продолжается
      // (владелец 31.10.2026).
      adoptChatSessionGeneration(chatId, role, generation);
      stopped += await cancelChatRunsFor(chatId, role);
    }
    return stopped;
  }

  // Стоп плана — не «пауза»: остановленный план новые пункты не принимает,
  // продолжить можно только новым планом. Живые ходы роли в этом чате гасим.
  app.post<{ Params: { id: string }; Body: { role_id?: unknown } }>(
    "/api/threads/:id/work-plan/stop",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      if (!isMember(chatId, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
      const roleId = typeof req.body?.role_id === "string" && req.body.role_id ? req.body.role_id : req.userId;
      const view = stopChatWorkPlan(chatId, roleId, "owner_stop");
      if (!view) return reply.code(404).send({ error: "Активного плана нет" });
      let stopped=0;
      for(const room of roomChatIds(chatId)){
        const { generation } = bumpChatGeneration({ chatId:room, roleId, reason: "owner_stop" });
        fencePairDeliveries({ chatId:room, roleId, generation });
        adoptChatSessionGeneration(room, roleId, generation);
        broadcastToUsers(memberIds(room).concat(ownerIdsForChat(room)), { type: "chat:work_plan", chat_id: room, plan: view });
        stopped += await cancelChatRunsFor(room, roleId);
      }
      return { plan: view, stopped };
    },
  );

  // Новая сессия без удаления истории (владелец 25.09.2026, docs/ПЛАН
  // Супер Помощник владельца/): сбрасывает pi_session_id роли в этом чате — агент
  // следующим сообщением поднимет разговор с нуля, сама лента остаётся
  // нетронутой. В ленту кладётся видимая метка-разделитель.
  app.post<{ Params: { id: string }; Body: { role_id?: string } }>(
    "/api/threads/:id/new-session",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      if (!isMember(chatId, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      const roleId = typeof req.body?.role_id === "string" ? req.body.role_id : "";
      if (!roleId) return reply.code(400).send({ error: "role_id обязателен" });
      if (!isMember(chatId, roleId))
        return reply.code(400).send({ error: "role_id не участник этого чата" });
      // Модельная сессия до правки: её надо продолжить после сброса Pi-сессии
      // (аудит 02.12.2026, п. 1: «Новая сессия» чистила только chat_sessions,
      // строка sessions и active_session_id оставались прежними).
      const previousSessionId = activeSessionIdOf(chatId);
      db.prepare("DELETE FROM chat_sessions WHERE chat_id = ? AND role_id = ?").run(
        chatId,
        roleId,
      );
      // Сброс замера контекста: после новой сессии прежнее занятое окно
      // показывать нельзя (D1 карточки e11eae7a — «после reset/compaction
      // нет старого контекста»).
      resetChatContext(chatId, roleId);
      clearChatWorkPlan(chatId, roleId);
      broadcastToUsers(memberIds(chatId).concat(ownerIdsForChat(chatId)), { type: "chat:work_plan", chat_id: chatId, plan: { chat_id: chatId, role_id: roleId, revision: 0, items: [] } });

      // Карточка ebc4d338: fence ответа от старой сессии. Любые
      // pending в chat_message_queue со старым generation уходят в
      // superseded — поздний ответ прежней Pi-сессии НЕ попадёт в
      // новую. Это критично, когда в чате висит ответ старой
      // модели и пользователь нажал «новая сессия».
      // Идущий ход старой сессии обрываем, как «Стоп» (владелец 27.10.2026):
      // иначе он доживал вхолостую, держал живую ленту комнаты, и новый ход
      // получал немую — «думает» не показывалось до готового ответа.
      await stopRoomRuns(chatId, "owner_new_session", roleId);
      pauseChatGoalForFreshSession(chatId, roleId);
      cancelQuestionsForChat(chatId, roleId);
      db.prepare("DELETE FROM chat_checkpoint_transfers WHERE root_chat_id=? AND role_id=? AND (root_chat_id=? OR source_chat_id=?)")
        .run(rootChatIdOf(chatId),roleId,chatId,chatId);

      const id = uid();
      db.prepare(
        `INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, is_session_marker)
         VALUES (?, ?, 'Новая сессия', 'chat', ?, 1)`,
      ).run(id, roleId, chatId);
      // Канон §7 (аудит п. 1): маркер в ленте — это продолжение модельной
      // сессии, а не только новая Pi-сессия. Новая строка `sessions`, прежняя
      // в архив, `chats.active_session_id` переключается на новую.
      if (previousSessionId) {
        const continued = continueSession(chatId, previousSessionId, { sessionId: `sess:${id}` });
        if (continued.adapted.length) {
          console.warn("[chat-session] новая сессия не создана:", continued.adapted.join("; "));
        }
      }
      db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(chatId);

      const message = loadChatMessage(id);
      broadcastToUsers(memberIds(chatId), { type: "chat:new", message });
      return { message };
    },
  );

  // «Сжать» (владелец 20.10.2026): принудительно сжать сессию роли в этом
  // чате — то же сжатие, что Pi делает сам при переполнении, но по кнопке.
  // Лента не трогается; роль продолжит ту же сессию, только короче.
  app.post<{ Params: { id: string }; Body: { role_id?: string } }>(
    "/api/threads/:id/compact",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      if (!isMember(chatId, req.userId)) return reply.code(404).send({ error: "Чат не найден" });
      if (roleFromUserId(req.userId)) return reply.code(403).send({ error: "Сжатие выбирает человек" });
      const roleId = typeof req.body?.role_id === "string" ? req.body.role_id : "";
      const role = roleFromUserId(roleId);
      if (!role || !isMember(chatId, roleId)) return reply.code(400).send({ error: "role_id не участник этого чата" });
      if (externalRuntime(role)) return reply.code(400).send({ error: "Внешний агент сжимает сессию сам" });
      const saved = db.prepare("SELECT pi_session_id FROM chat_sessions WHERE chat_id = ? AND role_id = ?").get(chatId, roleId) as { pi_session_id: string } | undefined;
      if (!saved) return reply.code(409).send({ error: "Сессии ещё нет — сжимать нечего" });
      try {
        const preferences=readChatPreferences(chatId);
        await startChatRun({ chatId, role, roleId, prompt: "", sessionId: saved.pi_session_id, compactOnly: true,
          model:preferences.model??undefined,thinkingLevel:preferences.thinkingLevel??undefined });
        // После сжатия прежнее занятое окно не показатель: нового ответа
        // модели ещё не было (D1 карточки e11eae7a).
        markChatContextCompacted(chatId, roleId);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "CHAT_RUN_BUSY") return reply.code(409).send({ error: "Роль сейчас отвечает — сожмите после ответа" });
        return reply.code(500).send({ error: error instanceof Error ? error.message : "Сжатие не удалось" });
      }
      return { ok: true };
    },
  );

  app.post<{Params:{id:string;messageId:string}}>(
    "/api/threads/:id/coordination/:messageId/stop",{preHandler:authPre},async(req:any,reply)=>{
      if(!isMember(req.params.id,req.userId))return reply.code(404).send({error:"Чат не найден"});
      const row=db.prepare("SELECT steps FROM chat_messages WHERE id=? AND chat_id=?").get(req.params.messageId,req.params.id) as {steps:string}|undefined;
      const c=row?coordinationCardData(row):undefined;
      if(!c)return reply.code(404).send({error:"Обращение не найдено"});
      const origin=db.prepare("SELECT from_user_id FROM chat_messages WHERE id=?").get(c.origin_message_id) as {from_user_id:string}|undefined;
      if(!isOwner(req.userId) && origin?.from_user_id!==req.userId)return reply.code(403).send({error:"Остановить может автор вопроса или владелец"});
      if(c.terminal)return {stopped:0};
      // Обращение вызванной роли идёт мимо очереди сообщений: строки в
      // chat_message_queue у него нет, а question_id синтетический
      // («subagent:<uuid>»). Живой ленты хода вызванной роли тоже нет —
      // startLiveTurn зовут только роуты чата, а вызов роли идёт
      // напрямую через startChatRun. Поэтому прежняя проверка всегда
      // отвечала 409, и кнопка «Остановить обращение» на карточке
      // вызванной роли была безвредной, но бесполезной. Гасим ход роли
      // напрямую: в паре (чат, роль) он один (acquireChatRoleLock).
      if(typeof c.question_id==="string"&&c.question_id.startsWith("subagent:")){
        const stopped=await cancelChatRunsFor(c.child_chat_id,c.recipient_id);
        updateCoordination(c.question_id,c.recipient_id,{status:"cancelled",activity:stopped?"Обращение остановлено":"Обращение уже завершено",terminal:true,last_activity_at:new Date().toISOString()});
        return {stopped};
      }
      const q=db.prepare("SELECT id,status FROM chat_message_queue WHERE message_id=? AND role_id=?").get(c.question_id,c.recipient_id) as {id:string;status:string}|undefined;
      const live=liveTurnsOfChat(c.child_chat_id).find(t=>t.user_id===c.recipient_id && t.trigger_message_id===c.question_id);
      if(!q || (q.status==="done" && !live))return reply.code(409).send({error:"Вопрос уже передан в рабочую сессию. Остановить только это обращение отдельно от работы нельзя."});
      db.prepare("UPDATE chat_message_queue SET status='superseded',finished_at=datetime('now'),updated_at=datetime('now') WHERE id=? AND status IN ('pending','picked')").run(q.id);
      if(live){await cancelChatRunsFor(c.child_chat_id,c.recipient_id);}
      updateCoordination(c.question_id,c.recipient_id,{status:"cancelled",activity:"Обращение остановлено",terminal:true,last_activity_at:new Date().toISOString()});
      return {stopped:1};
    });

  // Остановить ход роли (кнопка «Остановить» в окне чата). Без role_id —
  // все идущие ходы этого чата. Написанное ролью до остановки ложится в
  // чат обычным ответом — остановка не стирает сделанное.
  app.post<{ Params: { id: string }; Body: { role_id?: string } }>(
    "/api/threads/:id/stop",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chatId = req.params.id;
      if (!isMember(chatId, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      const roleId =
        typeof req.body?.role_id === "string" && req.body.role_id ? req.body.role_id : undefined;
      // Та же кнопка iOS останавливает и серверный чек-лист. Сначала
      // фиксируем стоп и fence, затем отменяем ход: поздняя сдача и pending
      // доставка больше не могут продолжить следующие пункты.
      const targets = roleId ? [roleId] : [...new Set([
        ...chatMemberRoles(chatId).map(roleAccountId).filter((id): id is string => Boolean(id)),
        ...readChatWorkPlans(chatId).map(plan => plan.role_id),
      ])];
      for (const target of targets) {
        const plan = stopChatWorkPlan(chatId, target, "owner_stop");
        for(const room of roomChatIds(chatId)){
          const { generation } = bumpChatGeneration({ chatId:room, roleId: target, reason: "owner_stop" });
          fencePairDeliveries({ chatId:room, roleId: target, generation });
          adoptChatSessionGeneration(room, target, generation);
          if (plan) broadcastToUsers(memberIds(room).concat(ownerIdsForChat(room)), { type: "chat:work_plan", chat_id: room, plan });
        }
      }
      let stopped=0;
      for(const room of roomChatIds(chatId))
        stopped += await cancelChatRunsFor(room, roleId);
      return { stopped };
    },
  );

  // Добавить участника (создатель чата).
  app.post<{ Params: { id: string }; Body: { member_id?: string } }>(
    "/api/threads/:id/members",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chat = db.prepare("SELECT created_by FROM chats WHERE id = ?").get(req.params.id) as
        | { created_by: string }
        | undefined;
      if (!chat) return reply.code(404).send({ error: "Чат не найден" });
      if (!isChatCreationOwner(req.userId) || chat.created_by !== req.userId)
        return reply.code(403).send({ error: "менять участников может только владелец — создатель чата" });
      const memberId = String(req.body?.member_id || "").trim();
      if (!memberId) return reply.code(400).send({ error: "нужен member_id" });
      if (
        !db
          .prepare(
            "SELECT id FROM users WHERE id = ? AND COALESCE(archived, 0) = 0",
          )
          .get(memberId)
      )
        return reply.code(400).send({ error: "нет такого участника" });
      // Новичок не должен получить бейдж на всю историю до его появления:
      // отметка прочтения ставится на момент добавления (миграция 055).
      db.transaction(() => {
        db.prepare(
          `INSERT OR IGNORE INTO chat_members (chat_id, member_id, last_read_at)
           VALUES (?, ?, datetime('now'))`,
        ).run(req.params.id, memberId);
        syncChatKindFromMembers(req.params.id);
      })();
      return { chat: chatRow(req.params.id) };
    },
  );

  // Убрать участника (создатель чата; себя убрать нельзя).
  app.delete<{ Params: { id: string; memberId: string } }>(
    "/api/threads/:id/members/:memberId",
    { preHandler: authPre },
    async (req: any, reply) => {
      const chat = db.prepare("SELECT created_by FROM chats WHERE id = ?").get(req.params.id) as
        | { created_by: string }
        | undefined;
      if (!chat) return reply.code(404).send({ error: "Чат не найден" });
      if (!isChatCreationOwner(req.userId) || chat.created_by !== req.userId)
        return reply.code(403).send({ error: "менять участников может только владелец — создатель чата" });
      if (req.params.memberId === req.userId)
        return reply.code(400).send({ error: "себя из чата не убрать" });
      db.transaction(() => {
        db.prepare("DELETE FROM chat_members WHERE chat_id = ? AND member_id = ?").run(
          req.params.id,
          req.params.memberId,
        );
        syncChatKindFromMembers(req.params.id);
      })();
      return { chat: chatRow(req.params.id) };
    },
  );

  // Убрать чат = архивировать (карточка 0b7a8b81…, 21.10.2026). Строки НЕ
  // стираются: чат получает closed_at (уходит из общего списка, новые
  // сообщения не принимаются) и archived_at (отметка уборки, её не снимает
  // возврат задачи в работу). История, счётчики и статистика по задачам
  // остаются в базе.
  //
  // Право: системные комнаты — темы задач — убирает любой участник проекта
  // (создатель у них один на весь проект, проверка «только создатель» была
  // неприменима); личные и групповые переписки (dm, personal, handoff, wake)
  // — только их создатель.
  const archiveChatRoute = async (req: any, reply: any) => {
    const chat = chatRoomRow(req.params.id);
    if (!chat) return reply.code(404).send({ error: "Чат не найден" });
    if (!isMember(chat.id, req.userId))
      return reply.code(404).send({ error: "Чат не найден" });
    const right = archiveRight(chat, req.userId, isOwner(req.userId));
    if (!right.allowed) return reply.code(403).send({ error: right.reason });
    archiveChat(chat.id);
    await stopRoomRuns(chat.id, "owner_archive");
    // Убрали чат — его смыслы уезжают в память роли (владелец 02.12.2026).
    // Сам чат остаётся архивом и по-прежнему ищется инструментом; фоном,
    // чтобы уборка не ждала память.
    void exportChatEssence(chat.id).catch((error) => console.warn("[essence] выгрузка при уборке не прошла:", error));
    return { ok: true, archived: true, chat: chatRow(chat.id) };
  };

  app.delete<{ Params: { id: string } }>(
    "/api/threads/:id",
    { preHandler: authPre },
    archiveChatRoute,
  );

  // То же действие другим методом: DELETE в TaskFlow закрыт для
  // делегированных ролей (auth.ts), а тему задачи убирать вправе участник
  // проекта — в том числе роль.
  app.post<{ Params: { id: string } }>(
    "/api/threads/:id/archive",
    { preHandler: authPre },
    archiveChatRoute,
  );

  // Вернуть из архива (владелец 08.11.2026: «заархивировать, чтобы если что,
  // потом когда-нибудь вернуть»). Права те же, что на уборку.
  app.post<{ Params: { id: string } }>(
    "/api/threads/:id/unarchive",
    { preHandler: authPre },
    async (req: any, reply: any) => {
      const chat = chatRoomRow(req.params.id);
      if (!chat) return reply.code(404).send({ error: "Чат не найден" });
      if (!isMember(chat.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      // Исторический системный общий чат (MAK-267) остаётся в архиве навсегда.
      if (chat.id === "chat-shared")
        return reply.code(410).send({ error: "Исторический общий чат доступен только в архиве." });
      const right = archiveRight(chat, req.userId, isOwner(req.userId));
      if (!right.allowed) return reply.code(403).send({ error: right.reason });
      unarchiveChat(chat.id);
      return { ok: true, archived: false, chat: chatRow(chat.id) };
    },
  );

  // Владелец может окончательно удалить любой конкретный чат. Для остальных
  // по-прежнему нужны доступ к чату и право автора; архив не обязателен.
  app.post<{ Params: { id: string } }>(
    "/api/threads/:id/purge",
    { preHandler: authPre },
    async (req: any, reply: any) => {
      const chat = chatRoomRow(req.params.id);
      if (!chat) return reply.code(404).send({ error: "Чат не найден" });
      const trackerOwner = isOwner(req.userId);
      if (!trackerOwner && !isMember(chat.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      const right = purgeRight(chat, req.userId, trackerOwner);
      if (!right.allowed) return reply.code(403).send({ error: right.reason });
      // Сначала останавливаем ходы: удалять комнату из-под работающей роли
      // нельзя — её ответ писать будет уже некуда.
      await stopRoomRuns(chat.id, "owner_purge");
      const counts = purgeChat(chat.id);
      req.log?.info?.({ chatId: chat.id, ...counts }, "чат удалён окончательно");
      return { ok: true, deleted: true, ...counts };
    },
  );

  // Уборка лишних чатов (карточка 0b7a8b81…). Кандидаты — пустые темы
  // задач: без сообщений, без строк в очереди доставки, не тронутые два
  // часа, без живых попыток. Личные и групповые переписки в кандидаты не
  // попадают никогда.
  //
  // Два шага: сначала предпросмотр (сколько и какие), потом сама уборка —
  // и только после подтверждения (confirm: true в теле запроса).
  app.get("/api/threads/cleanup/candidates", { preHandler: authPre }, async (req: any, reply) => {
    if (!isOwner(req.userId) && roleFromUserId(req.userId) !== "code_orchestrator")
      return reply.code(403).send({ error: "Уборку запускает владелец" });
    const chats = cleanupCandidates();
    return { count: chats.length, chats };
  });

  app.post("/api/threads/cleanup", { preHandler: authPre }, async (req: any, reply) => {
    if (!isOwner(req.userId) && roleFromUserId(req.userId) !== "code_orchestrator")
      return reply.code(403).send({ error: "Уборку запускает владелец" });
    // Без подтверждения уборки не делаем: сначала человек должен увидеть
    // список и количество.
    if (req.body?.confirm !== true)
      return reply.code(400).send({ error: "Нужно подтверждение уборки" });
    const archived = runCleanup();
    return { archived: archived.length, chats: archived };
  });
}

// ===== Помощники онлайн-сессии (этап 2) =====

// Живой список: роли добавляются и отключаются без перезапуска.
const VALID_ROLES = { has: (role: string) => ROLE_NAMES.includes(role) };

/** Роли, которые реально есть среди участников чата. id вроде role_*
 *  считаются ролевыми, остальные id (владелец, гость) — нет. */
function chatMemberRoles(chatId: string): RoleName[] {
  const memberList = memberIds(chatId);
  const result: RoleName[] = [];
  for (const id of memberList) {
    const role = roleFromUserId(id);
    if (role && isMember(chatId,id)) result.push(role);
  }
  return result;
}

function roleFromUserId(userId: string): RoleName | null {
  const row = db
    .prepare("SELECT role, role_key, type FROM users WHERE id = ?")
    .get(userId) as
    | { role: string | null; role_key: string | null; type: string | null }
    | undefined;
  if (!row) return null;
  if (row.type !== "ai" || row.role !== "agent") return null;
  if (!row.role_key || !VALID_ROLES.has(row.role_key as RoleName)) return null;
  return row.role_key as RoleName;
}

/** Прочитать Idempotency-Key из HTTP-заголовков. HTTP-стандарт — `Idempotency-Key`,
 *  наш внутренний псевдоним — `x-delivery-id`. Приоритет у HTTP-стандарта;
 *  если заданы оба — берём `Idempotency-Key`. Возвращаем null, если оба
 *  пустые или заданы не как непустые строки. Клиент контролирует дедуп:
 *  повторная отправка с тем же ключом даст ровно одну доставку и один
 *  ответ, даже если `message_id` у двух запросов разные (важно для
 *  случая «упала сеть ДО того, как message_id вернулся в ответ»). */
export function readIdempotencyKey(req: { headers: Record<string, unknown> }): string | null {
  const headers = req.headers ?? {};
  const candidates: string[] = [];
  const idem = headers["idempotency-key"];
  if (typeof idem === "string" && idem.trim()) candidates.push(idem.trim());
  const xDelivery = headers["x-delivery-id"];
  if (typeof xDelivery === "string" && xDelivery.trim()) candidates.push(xDelivery.trim());
  return candidates[0] ?? null;
}

/** Проверить, не устарел ли ход по поколению; если устарел — поставить fence.
 *  Возвращаем true, если запись была fence-нута (т.е. дальше её брать в
 *  работу не надо). Используется в двух точках: до постановки в in-memory
 *  очередь (холодный fence) и после Pi-ответа (горячий fence — пока
 *  готовили, generation уже могла уехать через `/new-session`). */
export function fenceDeliveryIfStale(deliveryId: string, expectedGeneration: number): boolean {
  const row = db
    .prepare(
      `SELECT chat_id, role_id FROM chat_message_queue WHERE id = ?`,
    )
    .get(deliveryId) as
    | { chat_id: string; role_id: string }
    | undefined;
  if (!row) return false;
  const currentGen = currentChatGeneration(row.chat_id, row.role_id);
  if (currentGen <= expectedGeneration) return false;
  // pending или picked — fence-им обоих (chatQueue.fenceMessageDelivery это умеет).
  fenceMessageDelivery(deliveryId);
  return true;
}

/** Восстановление pending хода после рестарта процесса. Делает ТО ЖЕ,
 *  что живой маршрут: FIFO admission, fence если поколение уже не то,
 *  реальный Pi-вызов через deliverAgentReply, finally-close с разделением
 *  success/failure. Возвращает `replyId` сохранённого ответа либо null,
 *  если ход был fenced, Pi не выполнился, или роль дала сбой. */
class MessageForwardedToWork extends Error {
  constructor(readonly busy:boolean){super("Message forwarded to existing work");}
}
function retainForwardedDelivery(deliveryId:string):void {
  db.prepare("UPDATE chat_message_queue SET status='pending',picked_at=NULL,updated_at=datetime('now') WHERE id=? AND status='picked'").run(deliveryId);
}

const recoveringDeliveries = new Set<string>();
/**
 * Поднять доставку из строки очереди.
 *
 * ВНИМАНИЕ: queueRowId — это id СТРОКИ chat_message_queue (колонка id),
 * а НЕ delivery_id. Имя прежнее («deliveryId») путало: подмена молча
 * оставляла ход в очереди навсегда (29.10.2026 — так потерялось пробуждение
 * роли после выжимки вызванной роли).
 */
export async function recoverAgentDelivery(
  input: Parameters<typeof recoverAgentDeliveryOnce>[0],
): ReturnType<typeof recoverAgentDeliveryOnce> {
  if (recoveringDeliveries.has(input.queueRowId)) return {status:"skipped",replyId:null};
  // Reserve before any await without claiming that a queued delivery is executing.
  recoveringDeliveries.add(input.queueRowId);
  try { return await recoverAgentDeliveryOnce(input); }
  finally { recoveringDeliveries.delete(input.queueRowId); }
}

async function recoverAgentDeliveryOnce(input: {
  chatId: string;
  roleId: string;
  queueRowId: string;
}): Promise<{ status: "done" | "failed" | "fenced" | "skipped"; replyId: string | null }> {
  const { chatId, roleId } = input;
  const deliveryId = input.queueRowId;
  const row = db
    .prepare(
      `SELECT message_id, session_generation, status, payload_json FROM chat_message_queue
         WHERE id = ? AND chat_id = ? AND role_id = ?`,
    )
    .get(deliveryId, chatId, roleId) as
    | { message_id: string | null; session_generation: number; status: string; payload_json:string }
    | undefined;
  if (!row) return { status: "skipped", replyId: null };
  if (row.status === "done" || row.status === "superseded" || row.status === "failed") {
    return { status: "skipped", replyId: null };
  }
  // Fence: generation уже другая — не делаем Pi.
  const currentGen = currentChatGeneration(chatId, roleId);
  if (currentGen > row.session_generation) {
    fenceMessageDelivery(deliveryId);
    return { status: "fenced", replyId: null };
  }
  // message_id обязателен: без триггерного сообщения в БД Pi-вызов
  // нечего формировать.
  if (!row.message_id) {
    fenceMessageDelivery(deliveryId);
    return { status: "fenced", replyId: null };
  }
  const role = roleFromUserId(roleId);
  if (!role) {
    // Роль убрали из чата (или переименовали) — fence, а не
    // вечный picked. Нечего отвечать, отправитель не существует.
    fenceMessageDelivery(deliveryId);
    return { status: "fenced", replyId: null };
  }
  if(!isMember(chatId,roleId)){fenceMessageDelivery(deliveryId);return {status:"fenced",replyId:null};}
  const trigger=db.prepare("SELECT text,recipient_subtask_id,from_user_id FROM chat_messages WHERE id=? AND chat_id=?").get(row.message_id,chatId) as {text:string;recipient_subtask_id:string|null;from_user_id:string}|undefined;
  const saved=JSON.parse(row.payload_json);
  // An explicit goal starts with its own message id. Recover only that goal's
  // current first attempt, never the latest unrelated goal or the old text loop.
  const goalNoLongerOwnsDelivery = () => {
    if (saved.mode !== "goal") return false;
    if (!trigger || !isOwner(trigger.from_user_id) || isRoleAuthor(trigger.from_user_id)) return true;
    const goal = latestChatGoal(chatId);
    return !goal || goal.role_id !== roleId || goal.id !== row.message_id ||
      goal.status !== "active" || (goal.attempt_id !== null && goal.attempt_id !== row.message_id);
  };
  if (goalNoLongerOwnsDelivery()) {
    fenceMessageDelivery(deliveryId);
    return { status: "fenced", replyId: null };
  }
  const recipientSlot=saved.subtaskId ?? trigger?.recipient_subtask_id ?? undefined;
  const chatOnly=row.message_id.startsWith("review-return:") && saved.chatOnly===true;
  const activeDelivery=chatOnly || chatExecutionMode(chatId,row.message_id) === "chat" ? "idle"
    : trigger ? await deliverChatToWork(role,chatId,row.message_id,trigger.text,recipientSlot) : "idle";
  if(activeDelivery!=="idle"){
    if(activeDelivery==="busy"){
      messengerAmbiguityNotice(chatId,roleId,row.message_id);
    }
    return {status:"skipped",replyId:null};
  }
  // Уже «в работе» (picked) — второй раз не дёргаем Pi,
  // иначе получим второй ответ. Recovery-sweep вызывается
  // ДО того, как живые маршруты начали обрабатывать
  // новые ходы; in-memory очередь пересоздана, поэтому
  // pick ещё не выставлялся. Если всё же picked — пишем
  // диагностику и пропускаем: пусть висит, дожмёт другой
  // гонщик при следующем старте.
  if (row.status === "picked") {
    return { status: "skipped", replyId: null };
  }
  // FIFO owns admission: pending while waiting, picked only during execution.
  let replyId: string | null = null;
  let goalFencedInQueue = false;
  const fenceStaleGoal = () => {
    if (!goalNoLongerOwnsDelivery()) return false;
    goalFencedInQueue = true;
    fenceMessageDelivery(deliveryId);
    return true;
  };
  try {
    replyId = await enqueueChatReply(chatId, roleId, () => {
      // Ownership can change during FIFO wait or asynchronous context preparation.
      if (fenceStaleGoal()) return Promise.resolve(null);
      // The active turn can also read a background result while this waits.
      return backgroundOutputWasRead(deliveryId) ? Promise.resolve(null) : deliverAgentReply({
        chatId,
        role,
        triggerMessageId: row.message_id!,
        batchMessageIds:Array.isArray(saved.batchMessageIds)?saved.batchMessageIds:undefined,
        subtaskId:recipientSlot,
        hop: saved.hop ?? 0,
        mode: saved.mode,
        chatOnly,
        ...(saved.mode === "goal" ? {supersededGoal:fenceStaleGoal} : {}),
      });
    }, {deliveryId});
    if (goalFencedInQueue) return { status: "fenced", replyId: null };
    // Двойная проверка fence: пока готовили ответ, generation
    // могла уехать. Тогда закрываем как superseded и не светится
    // как success.
    if (fenceDeliveryIfStale(deliveryId, row.session_generation)) {
      return { status: "fenced", replyId: null };
    }
    // Pi не выдал ответа — ход закрываем как failed, чтобы
    // он не висел picked-вечно.
    const ok = replyId !== null || backgroundOutputWasRead(deliveryId);
    completeDurableDelivery(deliveryId, ok);
    return { status: ok ? "done" : "failed", replyId };
  } catch (error) {
    if(error instanceof MessageForwardedToWork){retainForwardedDelivery(deliveryId);if(error.busy)messengerAmbiguityNotice(chatId,roleId,row.message_id!);return {status:"skipped",replyId:null};}
    console.warn(
      `[chats] recovery ход ${deliveryId} chat=${chatId} role=${role} не закрыт успешно:`,
      error instanceof Error ? error.message : error,
    );
    completeDurableDelivery(deliveryId, false);
    return { status: "failed", replyId: null };
  }
}

/** Распарсить явное @упоминание роли в тексте. Возвращает первую
 *  валидную роль в нижнем регистре, игнорируя прочие токены.
 *
 *  B4 (замечание Гермеса 21.09.2026): ранний разбор /\B@(\w+)/g ловил
 *  «ложные» упоминания в e-mail и URL — например, в тексте
 *  «напиши на support@acme.com» роль @acme считалась упомянутой.
 *  Теперь матчинг требует ГРАНИЦЫ СЛОВА слева: перед @ должна быть
 *  либо пустая строка, либо знак препинания/пробел. Это убирает
 *  матчи внутри e-mail/URL и оставляет чистую разметку
 *  «... @роль ...» в любой точке текста. */
function parseRoleMention(text: string): RoleName | null {
  // (?<![\p{L}\p{N}_]) — «перед @ не должно быть буквы/цифры/_».
  // Используем Unicode-классы, чтобы ловить кириллицу тоже — на случай,
  // если в будущем имена ролей на русском; сейчас они латиницей, но
  // правило не зависит от языка исходного текста.
  const matches = text.toLowerCase().matchAll(
    /(?<![\p{L}\p{N}_])@([a-z_][a-z0-9_]*)/gu,
  );
  for (const m of matches) {
    const candidate = m[1];
    if (VALID_ROLES.has(candidate as RoleName)) {
      return candidate as RoleName;
    }
  }
  // Телефон подставляет имя участника, как его видит человек: «@Разработчик»,
  // «@Дизайнер интерфейсов» (22.09.2026). Имена берём из учёток ролей;
  // длинные проверяем первыми, чтобы составное имя не перехватило короткое.
  const lower = text.toLowerCase();
  const named = [...ROLE_NAMES]
    .map((role) => ({
      role,
      name: (
        (db.prepare("SELECT name FROM users WHERE role_key = ?").get(role) as
          | { name?: string }
          | undefined)?.name ?? ""
      ).toLowerCase(),
    }))
    .filter((r) => r.name)
    .sort((a, b) => b.name.length - a.name.length);
  for (const r of named) {
    const at = lower.indexOf(`@${r.name}`);
    if (at < 0) continue;
    const before = at > 0 ? lower[at - 1] : "";
    if (before && /[\p{L}\p{N}_]/u.test(before)) continue;
    return r.role;
  }
  return null;
}

/** Все упомянутые роли по порядку появления в тексте, без повторов:
 *  «@architect @qa, что думаете?» — отвечают обе. Те же правила границы
 *  слова, что у parseRoleMention (e-mail и URL не считаются). */
export function parseRoleMentions(text: string): RoleName[] {
  const lower = text.toLowerCase();
  const found: Array<{ role: RoleName; at: number; end: number }> = [];
  for (const m of lower.matchAll(/(?<![\p{L}\p{N}_])@([a-z_][a-z0-9_]*)/gu)) {
    if (VALID_ROLES.has(m[1] as RoleName)) {
      found.push({ role: m[1] as RoleName, at: m.index!, end: m.index! + m[0].length });
    }
  }
  const named = [...ROLE_NAMES]
    .map((role) => ({
      role,
      name: (
        (db.prepare("SELECT name FROM users WHERE role_key = ?").get(role) as
          | { name?: string }
          | undefined)?.name ?? ""
      ).toLowerCase(),
    }))
    .filter((r) => r.name)
    .sort((a, b) => b.name.length - a.name.length);
  for (const r of named) {
    const token = `@${r.name}`;
    for (let at = lower.indexOf(token); at >= 0; at = lower.indexOf(token, at + 1)) {
      const before = at > 0 ? lower[at - 1] : "";
      if (before && /[\p{L}\p{N}_]/u.test(before)) continue;
      // Уже занято более длинным именем («@Дизайнер интерфейсов»).
      if (found.some((f) => at >= f.at && at < f.end)) continue;
      found.push({ role: r.role, at, end: at + token.length });
    }
  }
  found.sort((a, b) => a.at - b.at);
  return [...new Set(found.map((f) => f.role))];
}

/** Эмбеддинги ролей (role_embeddings). Хранится как BLOB Float32. Читаем
 *  ленивым загрузчиком: таблица небольшая (8 ролей), но дёргать её на
 *  каждое сообщение вхолостую тоже незачем, поэтому оборачиваем в Map. */
const roleEmbeddingCache = new Map<
  RoleName,
  { vec: Float32Array | null; tags: string[] }
>();

function loadRoleEmbeddings(): Map<RoleName, { vec: Float32Array | null; tags: string[] }> {
  if (roleEmbeddingCache.size > 0) return roleEmbeddingCache;
  const rows = db
    .prepare("SELECT role, embedding, tags FROM role_embeddings")
    .all() as Array<{ role: string; embedding: Buffer; tags: string | null }>;
  for (const row of rows) {
    if (!VALID_ROLES.has(row.role as RoleName)) continue;
    let vec: Float32Array | null = null;
    if (row.embedding && row.embedding.byteLength > 0) {
      vec = new Float32Array(
        row.embedding.buffer,
        row.embedding.byteOffset,
        row.embedding.byteLength / 4,
      );
    }
    let tags: string[] = [];
    if (row.tags) {
      try {
        const parsed = JSON.parse(row.tags);
        if (Array.isArray(parsed)) tags = parsed.filter((t) => typeof t === "string");
      } catch { /* тихо: битый tags = пустой список */ }
    }
    roleEmbeddingCache.set(row.role as RoleName, { vec, tags });
  }
  return roleEmbeddingCache;
}

function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/** Определить роль-адресата сообщения в чате.
 *
 *  Приоритет:
 *    1) явное @упоминание роли в тексте — валидируется по составу участников.
 *       R1 (замечание Гермеса 21.09.2026): проверка поднята НАД веткой
 *       memberRoles.length === 1. Иначе в direct-чате @роль проверяется
 *       в коде, но в груповом при одной роли мы раньше отдавали её без
 *       проверки mention — @роль всё равно мог существовать, но
 *       упоминание было бы проигнорировано в пользу дефолта «единственная
 *       роль в чате». Это не ошибка, но это «тихая подмена»: пользователь
 *       написал @qa, а в коде было «раз в чате одна роль, отвечает она».
 *       Теперь @упоминание всегда побеждает, даже в прямом чате с одной
 *       ролью.
 *    2) «Авто» — семантический подбор против role_embeddings (как делает
 *       dispatch.pickRole, но без taskId: текстом сообщения напрямую);
 *    3) null — никому не отвечаем, молчание корректнее чужой роли.
 *
 *  Семантический шаг может вернуть null (нет эмбеддингов, модель ушла в
 *  ошибку, ни одна роль не похожа) — это нормальный исход, не ошибка. */
export async function pickRoleForChat(args: {
  messageText: string;
  memberRoles: RoleName[];
}): Promise<RoleName | null> {
  const { messageText, memberRoles } = args;
  if (memberRoles.length === 0) return null;

  // 1) явное @упоминание — самый сильный сигнал (R1: побеждает даже
  //    в direct-чате с одной ролью). Если @роль указана явно, но её нет
  //    среди участников, мы НЕ подменяем её «единственной ролью чата»:
  //    это тихая подмена намерения пользователя. Возвращаем null, и
  //    вызывающая сторона решает, что делать (в нашем случае —
  //    просто не отвечать).
  const mention = parseRoleMention(messageText);
  if (mention) {
    if (memberRoles.includes(mention)) return mention;
    return null;
  }

  // 2) «Авто»: семантический подбор. Только если в чате больше одной
  //    роли — иначе выбор очевиден и тратить токены на эмбеддинг
  //    незачем.
  if (memberRoles.length < 2) return memberRoles[0];

  try {
    const { getEmbeddings } = await import("../lib/embeddingClient.js");
    const text = messageText.trim();
    if (!text) return null;
    const result = await getEmbeddings(text, { purpose: "chat" });
    const query = new Float32Array(result.embeddings as number[]);
    if (query.length === 0) return null;

    const roles = loadRoleEmbeddings();
    let bestRole: RoleName | null = null;
    let bestScore = -Infinity;
    for (const role of memberRoles) {
      const entry = roles.get(role);
      if (!entry?.vec) continue;
      const score = cosine(query, entry.vec);
      if (score > bestScore) {
        bestScore = score;
        bestRole = role;
      }
    }
    return bestRole;
  } catch (error) {
    // Эмбеддинги — улучшение, а не условие запуска. Сетевая ошибка или
    // пустой каталог — молча возвращаем null, как если бы роль не
    // определилась. Никаких пробросов наверх.
    console.warn(
      `[chats] семантический подбор роли не удался:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/** Максимум сообщений, которые кладём в контекст агенту при первом ходе
 *  сессии. Дальше сессия помнит разговор сама, и в ход идут только новые
 *  сообщения (см. deliverAgentReply). */
const CHAT_AGENT_CONTEXT_MESSAGES = 20;
/** Потолок новых сообщений в продолжении сессии — если роль долго молчала
 *  в оживлённой группе. */
const CHAT_AGENT_FOLLOWUP_MESSAGES = 30;

/** Сколько раз подряд роли могут передать слово друг другу через @имя,
 *  пока в разговор не вмешается человек. Страховка от бесконечного
 *  пинг-понга: живой разговор двух-трёх ролей укладывается с запасом. */
export const MAX_AGENT_HOPS = 4;

/** Кому отвечать на новое сообщение в чате и поставить их ходы в очередь.
 *
 *  Сообщение человека:
 *    1) явные @упоминания участников — отвечают ВСЕ упомянутые, каждый в
 *       своей очереди (разные роли работают параллельно);
 *    2) без упоминаний — в ЛИЧНОМ чате отвечает его роль (адресация
 *       неявная), в групповом и общем никто не просыпается: сообщение
 *       ложится в ленту как контекст (владелец 06.10.2026);
 *    3) упомянута роль, которой нет в чате, — молчание (не подменяем
 *       адресата).
 *
 *  Сообщение роли (передача слова, владелец 01.10.2026: «чтобы роли
 *  переписывались между собой без тупняка»): отвечают только те коллеги,
 *  кого роль явно позвала через @имя, не больше двух, и не дальше
 *  MAX_AGENT_HOPS передач подряд. */
/** Visible but not dispatched: the original delivery remains pending until its slot is selected. */
function messengerAmbiguityNotice(chatId:string,roleId:string,messageId:string):void {
  if(db.prepare("SELECT 1 FROM chat_messages WHERE chat_id=? AND from_user_id=? AND reply_to_message_id=? AND message_type='system'").get(chatId,roleId,messageId))return;
  const id=uid();
  db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,reply_to_message_id,message_type) VALUES(?,?,?,'chat',?,?,'system')").run(id,roleId,"У адресата несколько работающих этапов. Укажите конкретный этап в теме задачи; исходное сообщение сохранено и ожидает доставки.",chatId,messageId);
  broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(id)});
}

/**
 * Режим работы чата по последнему сообщению человека: «Планирование» и
 * «Глубокое исследование» меняют доступный набор команд (D3 карточки
 * e11eae7a). Ответы ролей режим не меняют — берём последнее человеческое
 * сообщение чата.
 */
function chatWorkMode(chatId: string): ChatWorkMode {
  const row = db
    .prepare(
      `SELECT m.work_mode, m.chat_mode FROM chat_messages m
         JOIN users u ON u.id = m.from_user_id
        WHERE m.chat_id = ? AND u.type != 'ai'
        ORDER BY m.rowid DESC LIMIT 1`,
    )
    .get(chatId) as { work_mode: string | null } | undefined;
  // Точный режим — chat_mode (миграция 252); work_mode оставлен совместимым.
  const value = (row as { chat_mode?: string | null } | undefined)?.chat_mode ?? row?.work_mode;
  try {
    return parseChatWorkMode(value ?? "work");
  } catch {
    return "work";
  }
}

/** Модель из пилюли окна ввода: короткая строка или null («как у роли»). */
function chatModelChoice(value: unknown): string | null {
  return typeof value === "string" && /^[\w.:\/-]{1,120}$/.test(value.trim()) ? value.trim() : null;
}

/** Ветка под сообщение владельца. Возвращает true, если просьбу забрала ветка
 *  и в основной комнате отдельный ход уже не нужен.
 *
 *  Почему ветка, а не «подмешать в текущий ход»: подмешивание не даёт ни
 *  видимой реакции, ни отдельного потока — владелец писал три сообщения и
 *  получал тишину, пока роль копалась в первом. Ветка отвечает сразу и
 *  работает параллельно. Ветки не ветвятся, на ответ роли ветки нет, темы
 *  задач и общий чат не трогаем. */
/** Новое сообщение владельца важнее текущего хода (владелец 23.10.2026:
 *  «зачем подмешивание — останови текущую задачу и займись новым»).
 *  Подмешивание держало ответ на полчаса: роль продолжала гонять инструменты,
 *  а сообщение лежало в её контексте без ответа. Останавливаем ход и запускаем
 *  новый — по новому сообщению. */
/** Корневая комната разговора: ветка ведёт к ней (ветки — части одного
 *  разговора, а не отдельные чаты). */
function rootChatIdOf(chatId: string): string {
  const row = db.prepare("SELECT COALESCE(branch_of_chat_id, parent_chat_id) AS parent FROM chats WHERE id=?").get(chatId) as
    | { parent: string | null }
    | undefined;
  return row?.parent ?? chatId;
}

/** Комнаты разговора: корень и все его ветки. Роль работает в ветке, а
 *  прерывает её владелец из корня — значит граница проходит по всем. */
function roomChatIds(chatId: string): string[] {
  const root = rootChatIdOf(chatId);
  const branches = db
    .prepare("SELECT id FROM chats WHERE COALESCE(branch_of_chat_id, parent_chat_id)=?")
    .all(root) as Array<{ id: string }>;
  return [root, ...branches.map((b) => b.id)];
}

/** Дождаться, пока прерванный ход запишет свой частичный ответ с меткой
 *  stop_reason (владелец 31.10.2026). Отмена гасит сессию, но сохранение
 *  ответа идёт отдельным шагом; без ожидания новое сообщение стартует
 *  раньше, чем написанное прежним ходом попало в историю. */
async function waitForStopMarker(
  chatId: string,
  roleId: string,
  triggerMessageId: string | undefined,
  timeoutMs = 3_000,
): Promise<void> {
  if (!triggerMessageId) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = db
      .prepare(
        `SELECT 1 FROM chat_messages
          WHERE chat_id = ? AND from_user_id = ? AND reply_to_message_id = ?
            AND stop_reason IS NOT NULL
          LIMIT 1`,
      )
      .get(chatId, roleId, triggerMessageId);
    if (row) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function queuedRowFor(req: any, reply: any): QueuedRow | null {
  if (!isMember(req.params.id, req.userId)) { reply.code(404).send({ error: "Чат не найден" }); return null; }
  const row = queuedById(req.params.id, req.params.messageId);
  if (!row) { reply.code(404).send({ error: "Отложенного сообщения нет: оно уже ушло или убрано", ...composerStatus(req.params.id) }); return null; }
  if (row.user_id !== req.userId && !isOwner(req.userId)) { reply.code(403).send({ error: "Чужое отложенное сообщение" }); return null; }
  return row;
}

/** Идёт ли в чате (или его ветках) ход любой из его ролей. */
function ownerTurnLive(chatId: string): boolean {
  const roleIds = chatMemberRoles(chatId).map((role) => roleAccountId(role)).filter((id): id is string => Boolean(id));
  if (!roleIds.length) return false;
  // A delegated turn in a different chat cannot hold this composer queue.
  return liveTurnsOfChat(chatId).some((turn) => roleIds.includes(turn.user_id));
}

/** Сообщение, которое ещё не ушло роли: тот же вид, что у сообщения чата, плюс queued. */
function queuedMessageView(id: string, chatId: string, userId: string, text: string, mode: ChatWorkMode): Record<string, unknown> {
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const base = { id, from_user_id: userId, text, channel: "chat", chat_id: chatId, work_mode: mode, created_at: now };
  try {
    return { ...formatChatMessage({ ...base, from_user_name: (db.prepare("SELECT name FROM users WHERE id = ?").get(userId) as { name?: string } | undefined)?.name }), queued: true };
  } catch {
    return { ...base, queued: true };
  }
}

/** Отправить отложенное так же, как обычное сообщение владельца. */
async function releaseQueuedMessage(row: QueuedRow, steer: boolean, batchHold=false): Promise<boolean> {
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(row.body_json); } catch { /* пустое тело — сработает проверка текста */ }
  const headers: Record<string, unknown> = row.idempotency_key ? { "idempotency-key": row.idempotency_key } : {};
  let status = 200;
  const fakeReply: any = { code(n: number) { status = n; return fakeReply; }, send() { return fakeReply; } };
  const result = await postChatMessage(
    { params: { id: row.chat_id }, userId: row.user_id, body, headers, log: console },
    fakeReply,
    { release: true, steer, messageId: row.message_id, batchHold },
  );
  return status === 200 && Boolean(result?.message);
}

async function releaseQueuedBatch(rows:QueuedRow[]):Promise<boolean>{
  const last=rows[rows.length-1];
  for(const row of rows){
    if(!db.prepare("SELECT 1 FROM chat_messages WHERE id=? AND chat_id=?").get(row.message_id,row.chat_id)
      && !await releaseQueuedMessage(row,false,true))return false;
  }
  let body:Record<string,unknown>={};
  try{body=JSON.parse(last.body_json);}catch{return false;}
  await dispatchRoleReplies({
    chatId:last.chat_id,messageId:last.message_id,fromUserId:last.user_id,
    text:rows.map(row=>row.text).join("\n\n"),hop:0,mode:parseChatWorkMode(body.work_mode),
    idempotencyKey:last.idempotency_key,batchMessageIds:rows.map(row=>row.message_id),
  });
  return true;
}
configureQueuedRelease({
  isBusy:ownerTurnLive,release:releaseQueuedMessage,releaseBatch:releaseQueuedBatch,
  batchKey:row=>{
    // Ответ на открытый вопрос/команда сохраняет собственную семантику.
    if(row.text.trim().startsWith("/") || db.prepare("SELECT 1 FROM chat_questions WHERE chat_id=? AND status='open' LIMIT 1").get(row.chat_id))return row.message_id;
    return JSON.stringify(parseRoleMentions(row.text).sort());
  },
});


/** Опции обработчика сообщений: release — сообщение уже отложено и теперь
 *  уходит (не откладывать и не прерывать ход заново); steer — вставить в
 *  идущий ход, а не открывать ветку; messageId — сохранить id, который
 *  клиент уже видел у отложенного. */
interface PostMessageOpts { release?: boolean; steer?: boolean; messageId?: string; batchHold?:boolean }

// Ответ на вопрос роли номером варианта («2» или «1.2») — этап 3 плана
// note://a2475482: кнопки и текст не должны расходиться. Понимаем только
// короткий номер при ОТКРЫТОМ вопросе у этого же сообщения-вопроса, иначе
// обычный текст остаётся обычным текстом.
function answerQuestionByNumber(chatId: string, text: string, replyTo: string | null): { answer: AnswerPayload; questionId: string; payload: ReturnType<typeof payloadOf> } | null {
  const clean = text.trim();
  const match = /^(?:(\d{1,2})\s*[.)\-]\s*)?(\d{1,2})$/.exec(clean.length <= 6 ? clean : "");
  if (!match) return null;
  const replied = replyTo
    ? (db.prepare("SELECT id FROM chat_questions WHERE chat_id=? AND message_id=? ORDER BY created_at DESC LIMIT 1").get(chatId, replyTo) as { id: string } | undefined)
    : undefined;
  const question = (replied ? questionById(replied.id) : undefined) ?? openQuestionOfChat(chatId);
  if (!question || question.status !== "open" || isHermesApproval(question) || isT3Approval(question)) return null;
  if (replyTo && question.message_id && question.message_id !== replyTo) return null;
  const payload = payloadOf(question);
  const questionIndex = match[1] ? Number(match[1]) - 1 : 0;
  const optionIndex = Number(match[2]) - 1;
  const item = payload.questions[questionIndex];
  const option = item?.options[optionIndex];
  if (!item || !option) return null;
  try {
    return { answer: validateAnswerPayload(payload, [{ questionIndex, selected: [option.label] }]), questionId: question.id, payload };
  } catch {
    return null;
  }
}

async function postChatMessage(req: any, reply: any, opts: PostMessageOpts = {}): Promise<any> {
      if (!isMember(req.params.id, req.userId))
        return reply.code(404).send({ error: "Чат не найден" });
      // Архивная комната содержимое не принимает: явный отказ, а текст
      // (спецификация §8) остаётся в поле у отправителя — клиент его не стирает.
      const archivedRoom = db.prepare("SELECT archived_at FROM chats WHERE id = ?").get(req.params.id) as { archived_at: string | null } | undefined;
      if (archivedRoom?.archived_at)
        return reply.code(409).send({
          error: "Комната в архиве: отправка не выполнена, текст остался у тебя",
          code: "chat_archived",
          draft_kept: true,
        });
      // Роль выключена — личная комната новые сообщения не принимает. Раньше
      // сообщение уходило в никуда (доставки нет, роль не запускается) и молча
      // терялось: теперь явный отказ, текст остаётся у отправителя, история цела.
      if (personalRoomOfDisabledRole(req.params.id))
        return reply.code(409).send({
          error: "Роль выключена: сообщение не доставлено, история переписки сохранена",
          code: "role_disabled",
          draft_kept: true,
        });
      if (isDirectRoom(req.params.id) && !db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(req.params.id, req.userId))
        return reply.code(403).send({ error: "Это личная переписка ролей: её можно читать, писать — в личной комнате роли" });
      let mode: ChatWorkMode;
      try { mode = parseChatWorkMode(req.body?.work_mode); }
      catch { return reply.code(400).send({error: "Неизвестный режим работы"}); }
      if (mode !== "work" && roleFromUserId(req.userId)) return reply.code(403).send({error: "Режим выбирает человек"});
      // Способ выполнения следует из привязки к задаче: старый клиент ещё шлёт поле, оно не влияет.
      if (req.body?.execution_mode !== undefined && (!isOwner(req.userId) || roleFromUserId(req.userId))) return reply.code(403).send({error:"Способ выполнения следует из привязки к задаче"});
      const text = String(req.body?.text || "").trim();
      // MAK-98 и гейт формата ниже используют отправителя — считаем один раз.
      const senderRole = roleFromUserId(req.userId);
      // ФОРМАТ СООБЩЕНИЯ РОЛИ (карточка cea8d997). Тема задачи — то же место,
      // где пишут роли, поэтому гейт тот же: очевидное сервер заменяет сам
      // (таблица Markdown → блок table), неверный блок роль получает назад
      // с образцом и переписывает. Текст владельца не трогаем: он пишет в чат
      // сам, и молча переписанная его таблица — потеря его слов.
      let storedText = text;
      if (senderRole && text) {
        const formatted = applyRoleFormat(text);
        if (formatted.problems.length) {
          return reply.code(400).send({ error: roleFormatRefusal(formatted), code: "role_format" });
        }
        storedText = formatted.text;
      }
      // Быстрые ответы (кнопки-развилки) и в ПРОМЕЖУТОЧНОМ сообщении роли
      // (владелец 24.10.2026: «задавай, если что, мне вопрос с вариантами
      // ответов — развилки»). Раньше строка `БЫСТРО:` разбиралась только в
      // финальном ответе роли (extractQuickReplies ниже), и вопрос в середине
      // хода оставался без кнопок: развилку нельзя было нажать. Ответ
      // владельца приходит подмешиванием в этот же ход (chatSteering).
      let quickReplies: string[] | null = null;
      if (senderRole && storedText) {
        const extracted = extractQuickReplies(storedText);
        if (extracted.replies) {
          quickReplies = extracted.replies;
          storedText = extracted.clean;
        }
      }
      // Промежуточные сообщения ИИ в чате не валидируем по длине —
      // иначе агент падает на 400 посреди работы (владелец 04.10.2026).
      // Лимит остаётся только для финального ответа роли (см. ниже,
      // truncateAgentText): сообщение в чат всегда доходит, просто короче.
      if (mode === "deep_research") {
        // Глубокое исследование ведут Исследователь и Помощница владельца
        // (карточка e11eae7a, пункт 3): Помощница отвечает сама своим
        // именем, исследователь ей не нужен.
        const members = chatMemberRoles(req.params.id);
        const allowed = members.includes("researcher") || members.includes("secretary");
        const foreignMention = parseRoleMentions(text).some((r) => r !== "researcher" && r !== "secretary");
        if (!allowed || foreignMention)
          return reply.code(400).send({error: "Глубокое исследование доступно в чате с Исследователем или с Помощником владельца"});
      }
      // Вложения без подписи — то же правило, что в /api/chat: пустой
      // текст ок, когда есть файлы («вот голосовое» без комментария),
      // а пустое совсем, без файлов — 400.
      const attachmentIds: string[] = Array.isArray(req.body?.attachment_ids)
        ? req.body.attachment_ids.filter(
            (id: unknown) => typeof id === "string" && id,
          )
        : [];
      if (!text && attachmentIds.length === 0)
        return reply.code(400).send({ error: "пустое сообщение" });

      const chatId = req.params.id;
      // Привязка к задаче (владелец 21.09.2026: «чтобы не комментарии они там
      // писать в самой задаче, а в чате переписываться»). Сообщение берёт
      // задачу у СВОЕГО чата; явный task_id в теле перекрывает её — этим
      // привязывается отдельное сообщение, когда чат живёт сам по себе.
      const chat = db
        .prepare<[string], { task_id: string | null; room_kind: string | null; closed_at: string | null }>(
          "SELECT task_id, room_kind, closed_at FROM chats WHERE id = ?",
        )
        .get(chatId);
      if (!chat) return reply.code(404).send({ error: "Чат не найден" });
      const remoteState=remoteThreadState();
      const remoteDraft=remoteState?.getDraft(chatId)??null;
      const remotePlacement=remoteState?.placement(chatId)??null;
      if(remoteDraft||remotePlacement){
        if(!remoteThreadPilotEnabled())return reply.code(409).send({error:"Удалённый тред недоступен. Запуск на ВМ запрещён.",draft_kept:true});
        // The normal chat modes stay on the selected environment; legacy
        // task cards and local-only demos are not valid remote execution.
        if(req.body?.task_id||text.startsWith("/openui-demo"))
          return reply.code(409).send({error:"Этот режим для удалённого треда пока не поддержан.",draft_kept:true});
        if(remoteDraft&&!isRemoteThreadOwner(chatId,req.userId))
          return reply.code(403).send({error:"Первое сообщение удалённого треда отправляет владелец."});
      }
      // Предпросмотр по явной команде владельца: одна запись, без вызова роли.
      if (text === "/openui-demo" || text === "/openui-demo f1" || text === "/openui-demo crypto" || text === "/openui-demo swift") {
        if (!isOwner(req.userId) || isRoleAuthor(req.userId))
          return reply.code(403).send({error:"Демо доступно владельцу"});
        if (chat.closed_at || chat.task_id || chat.room_kind === "task" ||
            attachmentIds.length || req.body?.task_id || req.body?.resume_goal_id || req.body?.replace_goal_id || mode === "goal")
          return reply.code(409).send({error:"Открой обычный чат для демо OpenUI"});
        if (text !== "/openui-demo swift")
          return reply.code(410).send({error:"Старый OpenUI отключён. Для официального Swift SDK: /openui-demo swift."});
        const demoId = uid();
        db.transaction(() => {
          db.prepare("INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, work_mode, chat_mode) VALUES (?, ?, ?, 'chat', ?, 'work', 'work')")
            .run(demoId, req.userId, phoneOpenUIDemoMessage, chatId);
          db.prepare("UPDATE chats SET updated_at=datetime('now') WHERE id=?").run(chatId);
        })();
        const message = loadChatMessage(demoId);
        broadcastToUsers(memberIds(chatId), {type:"chat:new",message});
        return {message};
      }
      let goalRoleID: string|undefined;
      const replaces = typeof req.body?.replace_goal_id==="string" ? req.body.replace_goal_id : undefined;
      const resumeId = typeof req.body?.resume_goal_id==="string" && req.body.resume_goal_id.trim() || undefined;
      if (req.body?.resume_goal_id !== undefined && (!resumeId || mode!=="work" || replaces))
        return reply.code(400).send({error:"Для продолжения укажи ID текущей цели и режим «Работа»."});
      if (mode==="goal" || resumeId) {
        const roles = chatMemberRoles(chatId);
        const role=roles.length===1 ? roles[0] : undefined;
        if(!isOwner(req.userId) || isRoleAuthor(req.userId) || chat.task_id || req.body?.task_id || !role || role==="hermes" || externalRuntime(role) || hermesPilotEnabled(chatId,role))
          return reply.code(400).send({error:"Постоянная цель доступна в чате с одной штатной ролью TaskFlow вне карточки задачи."});
        if(!text)return reply.code(400).send({error:"Напиши формулировку цели."});
        goalRoleID=roleAccountId(role) ?? undefined;
        if(!goalRoleID)return reply.code(400).send({error:"Не найден исполнитель цели."});
        const current=latestChatGoal(chatId);
        if(resumeId) {
          if(chat.closed_at || (db.prepare("SELECT archived_at FROM chats WHERE id=?").get(chatId) as {archived_at:string|null})?.archived_at)
            return reply.code(409).send({error:"Открой чат перед продолжением цели."});
          if(!current || current.id!==resumeId || current.role_id!==goalRoleID || !["paused","blocked"].includes(current.status))
            return reply.code(409).send({code:"goal_not_resumable",error:"Эта цель больше не на паузе или не является текущей.",goal:chatGoalView(current)});
          if(ownerTurnLive(chatId) || queuedOfChat(chatId).length ||
            db.prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=? AND role_id=? AND status IN ('pending','picked')").get(chatId,goalRoleID))
            return reply.code(409).send({code:"goal_chat_busy",error:"Чат ещё занят. Дождись конца текущего хода и нажми «Продолжить»."});
        } else if(replaces ? !current || current.id!==replaces || !goalStillOpen(current) : goalStillOpen(current))
          return reply.code(409).send({code:"goal_active",error:"В чате уже есть незавершённая цель. Чтобы заменить её, подтверди замену.",goal:chatGoalView(current)});
      }
      const chatTaskId = chat.task_id;
      const taskId =
        typeof req.body?.task_id === "string" && req.body.task_id
          ? req.body.task_id
          : chatTaskId;
      const replyTo = typeof req.body?.reply_to_message_id === "string" ? req.body.reply_to_message_id : null;
      if(replyTo && !db.prepare("SELECT 1 FROM chat_messages WHERE id=? AND chat_id=?").get(replyTo,chatId)) return reply.code(400).send({error:"Исходное сообщение не принадлежит этому чату"});
      if(taskId && !db.prepare("SELECT 1 FROM tasks WHERE id=?").get(taskId)) return reply.code(404).send({error:"Задача не найдена"});
      const sourceSlot=roleFromUserId(req.userId) && typeof req.body?.subtask_id==="string" ? req.body.subtask_id : null;
      const recipientSlot=typeof req.body?.recipient_subtask_id==="string" ? req.body.recipient_subtask_id : (chat.task_id && !senderRole ? slotFromMention(chat.task_id,text) : null);
      if(sourceSlot){
        const source=db.prepare("SELECT task_id FROM subtasks WHERE id=? AND agent_id=?").get(sourceSlot,req.userId) as {task_id:string}|undefined;
        if(!source)return reply.code(403).send({error:"Этап твоего хода не закреплён за тобой или относится к другой ветке — сообщение не отправлено. Дальше: проверь taskflow_my_tasks; если этап с тебя сняли — заверши ход и коротко опиши итог в ответе. Повтор того же вызова даст тот же отказ."});
      }
      if(recipientSlot){
        const recipient=db.prepare("SELECT task_id,agent_id FROM subtasks WHERE id=?").get(recipientSlot) as {task_id:string;agent_id:string}|undefined;
        if(!recipient || !isMember(chatId,recipient.agent_id))return reply.code(400).send({error:"Этап адресата не относится к согласованной ветке"});
      }
      const parentMessage=typeof req.body?.coordination_parent_message_id==="string" ? req.body.coordination_parent_message_id : replyTo;
      let coordinationHop=0;
      if(senderRole && parentMessage){
        const parent=db.prepare("SELECT q.payload_json,q.status,m.chat_id FROM chat_message_queue q JOIN chat_messages m ON m.id=q.message_id WHERE q.message_id=? AND q.role_id=?").get(parentMessage,req.userId) as {payload_json:string;status:string;chat_id:string}|undefined;
        if(parent){
          if(parent.status==="superseded" || !isMember(parent.chat_id,req.userId))return reply.code(409).send({error:"Исходная переписка больше недоступна"});
          coordinationHop=Number(JSON.parse(parent.payload_json).hop??0)+1;
        }
      }
      if(coordinationHop>MAX_AGENT_HOPS)return reply.code(409).send({error:"Лимит цепочки вопросов коллегам достигнут; продолжи работу или зафиксируй препятствие"});
      const outstanding=replyTo ? db.prepare("SELECT id,session_generation,status,payload_json FROM chat_message_queue WHERE message_id=? AND role_id=? AND chat_id=?").get(replyTo,req.userId,chatId) as {id:string;session_generation:number;status:string;payload_json:string}|undefined : undefined;
      const addressedSlot=outstanding ? JSON.parse(outstanding.payload_json).subtaskId ?? (replyTo ? (db.prepare("SELECT recipient_subtask_id FROM chat_messages WHERE id=?").get(replyTo) as {recipient_subtask_id:string|null}|undefined)?.recipient_subtask_id : null) : null;
      if(outstanding && addressedSlot && sourceSlot && addressedSlot!==sourceSlot)return reply.code(403).send({error:"Ответ должен исходить из адресованного этапа"});
      if(outstanding && (outstanding.status==="superseded" || fenceDeliveryIfStale(outstanding.id,outstanding.session_generation)))return reply.code(409).send({error:"Вопрос относится к предыдущему поколению сессии"});
      const id = opts.messageId ?? uid();
      const sourceMessage = senderRole && parentMessage ? db.prepare("SELECT chat_id FROM chat_messages WHERE id=?").get(parentMessage) as {chat_id:string}|undefined : undefined;
      const executionMode = goalRoleID ? "chat" : senderRole
        ? sourceSlot ? "card" : sourceMessage && isMember(sourceMessage.chat_id,req.userId) ? effectiveExecutionMode(sourceMessage.chat_id,parentMessage) : "chat"
        : isOwner(req.userId) && isCardHandoffCommand(text) ? "card" : effectiveExecutionMode(chatId);
      // Явный вызов команды («/skill:имя » или «/mcp:имя ») проверяется при
      // отправке: неизвестное имя отклоняется и НЕ исполняется; известный
      // навык подключается настоящим текстом, инструмент — реальным вызовом
      // в правах режима (карточка e11eae7a, пункт 5).
      const ownerGoal = !senderRole && isOwner(req.userId) && !isRoleAuthor(req.userId) && mode==="work" ? latestChatGoal(chatId) : null;
      const goalQuestion = ownerGoal?.status==="waiting" && ownerGoal.question_id ? questionById(ownerGoal.question_id) : undefined;
      const goalPlainAnswer = goalQuestion?.status==="open" && storedText && (!replyTo || replyTo===goalQuestion.message_id)
        && (!goalClarificationID(goalQuestion) || replyTo===goalQuestion.message_id || isGoalDraftApproval(goalQuestion))
        && payloadOf(goalQuestion).questions.length===1
        ? {questionId:goalQuestion.id, answer:{answers:[{questionIndex:0,selected:[],custom:storedText}]}} : null;
      let roleText = storedText;
      const slash = parseSlashInvocation(storedText);
      if (slash) {
        const targetRole = slashTargetRole(req.params.id, req.userId, slash, storedText);
        if (!targetRole)
          return reply.code(400).send({error:"Явную команду можно отправить роли, которая есть в чате: укажи @роль"});
        const resolution = await resolveSlashCommand({
          role: targetRole,
          invocation: slash,
          executionMode,
          mode,
          chatId: req.params.id,
        });
        if (!resolution.ok) return reply.code(400).send({ error: resolution.error });
        roleText = resolution.text;
      }
      // Отложенное сообщение (12.11.2026, как в T3 Code): пока роль в этом
      // чате отвечает, новое сообщение владельца не прерывает ход, а встаёт в
      // очередь. В ленте его нет — оно уйдёт роли после хода, или владелец
      // отправит его сразу («подмешать в ход») либо уберёт.
      // Тумблер «Откладывать сообщение, пока роль отвечает» (владелец
      // 14.11.2026): выкл. — сообщение уходит роли сразу, без очереди.
      if (!resumeId && !goalPlainAnswer && mode !== "goal" && getSetting("chat_queue_defer_enabled") && !opts.release && !senderRole && isOwner(req.userId) && !chatTaskId
        && (ownerTurnLive(chatId) || queuedOfChat(chatId).length > 0)) {
        const idemKey = readIdempotencyKey(req);
        const again = idemKey ? queuedByKey(chatId, idemKey) : undefined;
        if (!again) {
          enqueueQueued({ message_id: id, chat_id: chatId, user_id: req.userId, text: storedText, body_json: JSON.stringify(req.body ?? {}), idempotency_key: idemKey });
          emitComposerStatus(chatId);
        }
        const queuedId = again?.message_id ?? id;
        return { message: queuedMessageView(queuedId, chatId, req.userId, again?.text ?? storedText, mode), queued: true };
      }
      // Новое сообщение владельца останавливает текущий ход роли: отвечать
      // надо на новое, а не доканчивать старое (владелец 23.10.2026).
      //
      // Остановка идёт ДО вставки сообщения (владелец 19.11.2026): место в
      // ленте задаёт rowid, а прерванный ход сохраняет свой частичный ответ
      // отдельным шагом. Раньше сообщение владельца вставлялось первым и
      // оказывалось ВЫШЕ прерванного ответа; теперь порядок ленты —
      // вопрос1, прерванный ответ1, вопрос2, ответ2.
      //
      // Граница ставится ДО раскладки по веткам: пока роль занята прежней
      // работой, новое сообщение уходило в параллельную ветку, и прежняя
      // работа продолжалась — уточнение не мешало старому ходу. Теперь
      // прежняя работа останавливается, а роль отвечает в этой же комнате
      // на новое сообщение, со свежим контекстом (выжимка прежней работы).
      // В теме задачи и в теме-потоке это не делается: там сообщение идёт
      // в работу слота.
      // Права владельца у Помощника не превращают его статус в ввод человека.
      // «Отправить сейчас» (steer) — тоже прямое указание владельца: ход
      // останавливается, а сообщение уходит в новый запуск с контекстом
      // прежней работы той же сессии (владелец 29.11.2026).
      if (!resumeId && !goalPlainAnswer && (opts.steer || !opts.release) && !senderRole && !isRoleAuthor(req.userId) && isOwner(req.userId) && !chatTaskId) {
        try {
          const stopped = await interruptChatTurnForOwner(chatId, req.userId);
          // В чате пауза не нужна (владелец 23.10.2026: схема с паузой и
          // веткой-срезом — только для режима задачи): ход просто
          // останавливается, роль отвечает здесь же на новое сообщение.
          if (stopped) console.log(`[chats] ход остановлен новым сообщением владельца chat=${chatId}`);
        } catch (error) {
          console.warn(`[chats] остановка хода не удалась chat=${chatId}:`, error instanceof Error ? error.message : error);
        }
      }
      let acceptedGoal: ReturnType<typeof createChatGoal>|undefined;
      try { db.transaction(()=>{
      if(remoteDraft)remoteState!.bindFirst(chatId,req.userId,id);
      db.prepare(
        `INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, task_id, work_mode, chat_mode, model,message_type,reply_to_message_id,subtask_id,recipient_subtask_id,quick_replies)
         VALUES (?, ?, ?, 'chat', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, req.userId, storedText, chatId, taskId, mode === "goal" ? "work" : mode, mode, chat.task_id ? null : chatModelChoice(req.body?.model),req.body?.kind==="task_proposal"&&taskId?"task_proposal":null,replyTo,sourceSlot,recipientSlot,quickReplies?JSON.stringify(quickReplies):null);
      db.prepare("UPDATE chat_messages SET execution_mode=? WHERE id=?").run(executionMode,id);
      if(goalRoleID) acceptedGoal=resumeId
        ? resumeChatGoal({chatId,roleId:goalRoleID,goalId:resumeId,messageId:id})
        : createChatGoal({id,chatId,roleId:goalRoleID,text,replaces,serverPlan:true});
      if(isOwner(req.userId)&&!senderRole&&!chat.task_id)snapshotChatPreferences(id,chatId,chatModelChoice(req.body?.model));
      if(outstanding && ["pending","picked"].includes(outstanding.status)){
        pickDurableDelivery(outstanding.id);completeDurableDelivery(outstanding.id,true);
        db.prepare("UPDATE slot_topic_inbox SET delivered_at=datetime('now') WHERE message_id=? AND subtask_id IN (SELECT id FROM subtasks WHERE agent_id=?)").run(replyTo,req.userId);
      }
      })(); } catch(error) {
        if(error instanceof RemoteThreadConflict)return reply.code(409).send({error:error.message,draft_kept:true});
        if(error instanceof ChatGoalConflict)return reply.code(409).send({code:resumeId?"goal_not_resumable":"goal_active",error:error.message,goal:chatGoalView(latestChatGoal(chatId))});
        throw error;
      }
      if (acceptedGoal) publishChatGoal(chatId);
      if(ownerGoal?.status==="active") {
        const resumed=db.prepare("UPDATE chat_goals SET status='active',detail=NULL,updated_at=datetime('now') WHERE id=? AND status='paused' AND detail='Ход остановлен; цель не завершена.'").run(ownerGoal.id).changes;
        if(resumed)publishChatGoal(chatId);
      }
      if (!senderRole) autoTitleChat(chatId, text);
      db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(
        chatId,
      );

      // Файлы залиты заранее и лежат «ничьими» (chat_message_id = NULL,
      // task_id = NULL) — здесь их подбирает отправленное сообщение.
      // Берём только свои и только ещё не подобранные: чужое вложение к
      // своему сообщению не привяжется, даже если знать его
      // идентификатор. UPDATE, а не проверка через SELECT — ник заранее
      // не знает, какие из переданных id реально «ничейные», а лишний
      // SELECT ради этого был бы лишним раундом в БД.
      if (attachmentIds.length) {
        const attach = db.prepare(
          `UPDATE attachments SET chat_message_id = ?
             WHERE id = ? AND user_id = ?
               AND chat_message_id IS NULL AND task_id IS NULL`,
        );
        for (const attId of attachmentIds) attach.run(id, attId, req.userId);
      }

      if(senderRole && parentMessage && !outstanding)traceCoordination(()=>registerCoordinationOrigin(id,parentMessage,req.userId));
      const message = loadChatMessage(id);
      if (senderRole === "secretary" && replyTo) { cancelTelegramProgress(replyTo); captureTelegramFinal(id); }
      // MAK-98: вопрос роли берём под срок жизни, ответ — снимаем с учёта.
      try {
        if (replyTo) answerRoleQuestionsBy(chatId, req.userId, replyTo);
        else if (senderRole) answerRoleQuestionsBy(chatId, req.userId, null);
        if (senderRole && recipientSlot) {
            const toUserId = recipientUserIdFor(recipientSlot);
            if (toUserId) {
              openRoleQuestion({
                messageId: id,
                chatId,
                taskId,
                fromUserId: req.userId,
                toUserId,
                subtaskId: sourceSlot,
                recipientSubtaskId: recipientSlot,
                text,
              });
            }
          }
      } catch (error) {
        console.warn(
          `[chats] учёт вопроса роли не сработал для ${id}:`,
          error instanceof Error ? error.message : error,
        );
      }

      const audience = memberIds(chatId).filter((m) => m !== req.userId && isMember(chatId,m));
      broadcastToUsers([...audience, req.userId], {
        type: "chat:new",
        message,
      });

      if(opts.batchHold)return {message};

      // Новое сообщение владельца закрывает обсуждение ролей (спека v1.2 §8):
      // счётчик обменов принадлежит обсуждению, а не треду — следующий круг
      // начинается с чистым счётом. Иначе исчерпанный лимит висел бы вечно.
      if (isOwner(req.userId) && !senderRole) closeDiscussion(chatId);

      // Ответ номером варианта на открытый вопрос роли закрывает вопрос и
      // уходит в ждущий ход — без нового хода и без ветки (этап 3 плана).
      if (!resumeId && isOwner(req.userId) && !senderRole) {
        const byNumber=answerQuestionByNumber(chatId, storedText, replyTo);
        const numberedRow=byNumber ? questionById(byNumber.questionId) : undefined;
        const numbered = (numberedRow && isGoalDraftApproval(numberedRow) ? null : byNumber) ?? goalPlainAnswer ?? folderSearchPlainAnswer(chatId,replyTo,storedText) ?? serverClarificationPlainAnswer(chatId, replyTo, storedText);
        if (numbered && answerQuestionRowIfOpen(numbered.questionId, numbered.answer)) {
          linkScopeAnswerMessage(numbered.questionId,id);
          if (!replyTo) {
            const answered = questionById(numbered.questionId);
            if (answered?.message_id && isServerClarification(answered))
              db.prepare("UPDATE chat_messages SET reply_to_message_id=? WHERE id=? AND chat_id=? AND reply_to_message_id IS NULL")
                .run(answered.message_id,id,chatId);
          }
          goalQuestionAnswered(chatId,numbered.questionId);
          try { foldQuestionWidget(numbered.questionId); } catch (error) { console.warn("[chats] виджет вопроса не свёрнут:", error); }
          if (await maybeAnswerVisor(numbered.questionId, numbered.answer)) {
            return { message, question_answer: numbered.questionId, resumed: false };
          }
          const answered=questionById(numbered.questionId);
          const folder=answered ? await answerFolderSearch(answered,req.userId,numbered.answer,id) : null;
          if(folder?.handled) {
            if(folder.messageId)broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(folder.messageId)});
            return {message,question_answer:numbered.questionId,resumed:false};
          }
          if(answered && holdsClarifiedTurn(answered,numbered.answer))
            return {message,question_answer:numbered.questionId,resumed:false};
          const resumed = deliverAnswer(numbered.questionId, numbered.answer);
          if (!resumed) {
            try {
              await dispatchRoleReplies({ chatId, messageId: id, fromUserId: req.userId, text: storedText, hop: 0, mode });
            } catch (error) {
              console.warn(`[chats] ответ номером не поднял ход роли chat=${chatId}:`, error);
            }
          }
          return { message, question_answer: numbered.questionId, resumed };
        }
      }

      // Recognized read-only answers use the same history and delivery as roles,
      // but never create a role run, checklist, routing or reviewer request.
      if (mode==="work" && executionMode==="chat" && !senderRole && isOwner(req.userId) && !isRoleAuthor(req.userId)
          && !chat.closed_at && !chatTaskId && !taskId && !replyTo && !attachmentIds.length
          && !sourceSlot && !recipientSlot && !opts.steer && !resumeId && !acceptedGoal && !goalStillOpen(ownerGoal)) {
        const answer=resolveServerChatAnswer(storedText);
        if(answer && !isTelegramRoom(chatId)
            && !db.prepare("SELECT 1 FROM chat_questions WHERE chat_id=? AND status='open' LIMIT 1").get(chatId)
            && db.prepare("SELECT 1 FROM chats WHERE id=? AND branch_of_chat_id IS NULL AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=chats.id)=2").get(chatId)) {
          const roles=chatMemberRoles(chatId);
          const target=roles.length===1 && !externalRuntime(roles[0]) && !hermesPilotEnabled(chatId,roles[0])
            ? roleAccountId(roles[0]) : null;
          if(target && isMember(chatId,target)) {
            const answerId=uid();
            db.prepare(`INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, reply_to_message_id)
              VALUES (?, ?, ?, 'chat', ?, ?)`).run(answerId,target,answer.text,chatId,id);
            const serverAnswer=loadChatMessage(answerId);
            broadcastToUsers(memberIds(chatId), {type:"chat:new",message:serverAnswer});
            req.log?.info?.({rule:answer.ruleId,model_requests:0},"server chat answer");
            return {message, server_answer:serverAnswer};
          }
        }
      }

      // Свод ветки в основной чат (22.10.2026): ветка — отдельный поток, но
      // владельцу не нужно заглядывать в каждую. Ответ роли в ветке одной
      // строкой возвращается в комнату, из которой ветку открыли.
      try {
        if (senderRole) mirrorBranchResult(chatId, roleFromUserId(req.userId), storedText);
        if (senderRole) {
          const parentBranch = db.prepare("SELECT branch_of_chat_id FROM chats WHERE id = ?").get(chatId) as { branch_of_chat_id: string | null } | undefined;
          const roleId = roleAccountId(roleFromUserId(req.userId) ?? "builder");
          if (parentBranch?.branch_of_chat_id && roleId) postRoomSummaryIfAllBranchesAnswered(parentBranch.branch_of_chat_id, roleId);
        }
      } catch (error) {
        console.warn(`[chats] свод ветки в основной чат не удался:`, error instanceof Error ? error.message : error);
      }



      // Ветка на каждое сообщение владельца (22.10.2026): «принял — открыл
      // ветку — работаю там». Основная комната остаётся разговором, каждая
      // просьба живёт отдельным потоком и не ждёт конца чужого хода.
      let handledByBranch = false;
      try {
        handledByBranch = opts.steer || !!acceptedGoal || ownerGoal?.status==="active" || ownerGoal?.status==="waiting" || hermesPilotEnabled(chatId, "hermes") ? false : await fanOutOwnerMessage({
          chatId,
          messageId: id,
          text,
          fromUserId: req.userId,
          mode,
          hop: coordinationHop,
        });
      } catch (error) {
        console.warn(
          `[chats] ветка по сообщению ${id} не создалась:`,
          error instanceof Error ? error.message : error,
        );
      }

      // Этап 2: авто-ответ ролей. «Best effort»: ошибки НЕ откатывают уже
      // сохранённое сообщение и не роняют запрос — пользователь уже видит
      // своё сообщение в ленте.
      //
      // Помощник владельца (владелец 25.09.2026, docs/ПЛАН Супер Помощник владельца/) —
      // отдельная ветка: у него нет users.role_key. Его ходы тоже идут
      // через очередь: раньше второе сообщение подряд попадало на занятый
      // лок и молча терялось.

      try {
        if (!handledByBranch) await dispatchRoleReplies({
          chatId,
          messageId: id,
          fromUserId: req.userId,
          text: roleText,
          hop: coordinationHop,
          mode,
          idempotencyKey: readIdempotencyKey(req),
        });
      } catch (error) {
        console.warn(
          `[chats] постановка авто-ответа не удалась для chat=${chatId}:`,
          error instanceof Error ? error.message : error,
        );
      }

      return { message, ...(acceptedGoal ? {goal:chatGoalView(acceptedGoal)} : {}) };
}

async function interruptChatTurnForOwner(chatId: string, ownerId: string): Promise<boolean> {
  // Защита самой границы: агент не ждёт остановки хода, из которого пишет.
  if (!isMember(chatId, ownerId) || !isOwner(ownerId) || isRoleAuthor(ownerId)) return false;
  const roleIds = chatMemberRoles(chatId)
    .map((role) => roleAccountId(role))
    .filter((id): id is string => Boolean(id));
  if (!roleIds.length) return false;
  // Живой ход роли может идти в ветке разговора, а не в корне.
  const live = roomChatIds(chatId).flatMap((roomChat) => liveTurnsOfChat(roomChat));
  const running = roleIds.filter((roleId) => live.some((turn) => turn.user_id === roleId));
  if (!running.length) return false;
  for (const roleId of running) {
    try {
      // Граница применяется в той комнате, где реально идёт ход.
      const turnChatId = live.find((turn) => turn.user_id === roleId)?.chat_id ?? chatId;
      // Граница прерывания (карточка 252c400e): поколение → отмена →
      // ожидание фактической остановки. Порядок зафиксирован архитектором:
      // без границы старый ход сохранил бы право опубликовать свой итог.
      const result = await applyOwnerBoundary(
        { chatId: turnChatId, roleId, reason: "owner_interrupt" },
        {
          bumpGeneration: ({ chatId: c, roleId: r, reason }) =>
            bumpChatGeneration({ chatId: c, roleId: r, reason }).generation,
          cancelRuns: (c, r) => cancelChatRunsFor(c, r),
          waitIdle: (c, r, timeoutMs) => waitChatRunsIdle(c, r, timeoutMs).then(() => undefined),
        },
      );
      // Ходы старого поколения закрыты: поднятый заново после перезапуска
      // сервера он не должен ни начать новое действие, ни повторить эффект.
      fencePairDeliveries({ chatId: turnChatId, roleId, generation: result.generation });
      // Прерывание не начинает заново: та же сессия продолжается со всей
      // прежней памятью (владелец 31.10.2026). Поколение сессии догоняет
      // текущее, выжимка не переносится — следующее сообщение идёт в тот же
      // pi_session_id, а не в свежий ход с трёхсекционным пересказом.
      adoptChatSessionGeneration(turnChatId, roleId, result.generation);
      // Ход остановлен — но его частичный ответ пишет не отмена, а сам ход.
      // Ждём, пока он действительно ляжет в историю: новое сообщение не
      // должно обгонять сохранение написанного.
      const interruptedTurn = live.find(
        (turn) => turn.user_id === roleId && turn.chat_id === turnChatId,
      );
      await waitForStopMarker(
        turnChatId,
        roleId,
        interruptedTurn?.trigger_message_id,
      );
    } catch (error) {
      console.warn(`[chats] не удалось остановить ход ${roleId} в ${chatId}:`, error instanceof Error ? error.message : error);
    }
  }
  return true;
}


async function fanOutOwnerMessage(args: {
  chatId: string;
  messageId: string;
  text: string;
  fromUserId: string;
  mode?: ChatWorkMode;
  hop: number;
}): Promise<boolean> {
  const chat = db
    .prepare("SELECT kind, task_id, parent_chat_id, branch_of_chat_id, room_kind FROM chats WHERE id = ?")
    .get(args.chatId) as
    | { kind: ChatKind; task_id: string | null; parent_chat_id: string | null; branch_of_chat_id: string | null; room_kind: string | null }
    | undefined;
  if (!chat) return false;
  const roles = chatMemberRoles(args.chatId);
  const source = db
    .prepare("SELECT reply_to_message_id FROM chat_messages WHERE id = ? AND chat_id = ?")
    .get(args.messageId, args.chatId) as { reply_to_message_id: string | null } | undefined;
  const repliesToRole = Boolean(
    source?.reply_to_message_id &&
      db.prepare("SELECT 1 FROM chat_messages WHERE id = ? AND from_user_id LIKE 'role_%'").get(source.reply_to_message_id),
  );
  const roleId = roles.length === 1 ? roleAccountId(roles[0]) : null;
  if (!roleId) return false;
  // Занятость роли — не про этот чат, а про саму роль: пока у неё идёт ход
  // или ждёт сообщение в очереди (в любом чате), владельцу ответить некому и
  // ветка оправдана. Свободная роль отвечает обычным ходом в комнате.
  const busy = Boolean(
    db.prepare("SELECT 1 FROM chat_message_queue WHERE role_id = ? AND status IN ('pending','picked') LIMIT 1").get(roleId),
  ) || liveTurnsOfChat(args.chatId).some((turn) => turn.user_id === roleId);
  // Открытая ветка комнаты — та, где роль ещё не ответила по делу (одна
  // отбивка «Принял» ответом не считается). Второе сообщение под ту же
  // работу получит свою ветку только после закрытия этой.
  const openBranch = Boolean(
    db.prepare(
      `SELECT 1 FROM chats b
        WHERE b.branch_of_chat_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM chat_messages m
             WHERE m.chat_id = b.id AND m.from_user_id LIKE 'role_%'
               AND m.text NOT LIKE 'Принял: «%'
          )
        LIMIT 1`,
    ).get(args.chatId),
  );
  const fromOwner = isOwner(args.fromUserId) && !isRoleAuthor(args.fromUserId);
  const allowed = shouldFanOutOwnerMessage({
    fromOwner,
    direct: hasTwoThreadParticipants(args.chatId),
    roleMembers: roles.length,
    isBranch: Boolean(chat.branch_of_chat_id),
    isTaskTopic: false,
    isCommon: chat.room_kind === "common",
    repliesToRole,
    roleBusy: busy,
    openBranch,
  });
  if (!allowed || !ownerChatCreationAllowed()) return false;
  const branchId = uid();
  const copyId = uid();
  const branchAckId = uid();
  const parentAckId = uid();
  db.transaction(() => {
    db.prepare("INSERT INTO chats (id, title, kind, created_by, branch_of_chat_id, branch_of_message_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(branchId, fanoutTitle(args.text), chat.kind, args.fromUserId, args.chatId, args.messageId);
    db.prepare("INSERT INTO chat_members (chat_id, member_id) SELECT ?, member_id FROM chat_members WHERE chat_id = ?").run(branchId, args.chatId);
    db.prepare("INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id) VALUES (?, ?, ?, 'chat', ?)").run(copyId, args.fromUserId, args.text, branchId);
    db.prepare("INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, reply_to_message_id) VALUES (?, ?, ?, 'chat', ?, ?)").run(branchAckId, roleId, fanoutBranchAck(args.text, busy), branchId, copyId);
    db.prepare("INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, reply_to_message_id) VALUES (?, ?, ?, 'chat', ?, ?)").run(parentAckId, roleId, fanoutParentAck(args.text), args.chatId, args.messageId);
    db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id IN (?, ?)").run(args.chatId, branchId);
  })();
  broadcastToUsers(memberIds(branchId), { type: "chat:new", message: loadChatMessage(copyId) });
  broadcastToUsers(memberIds(branchId), { type: "chat:new", message: loadChatMessage(branchAckId) });
  broadcastToUsers(memberIds(args.chatId), { type: "chat:new", message: loadChatMessage(parentAckId) });
  await dispatchRoleReplies({
    chatId: branchId,
    messageId: copyId,
    fromUserId: args.fromUserId,
    text: args.text,
    hop: args.hop,
    mode: args.mode,
  });
  return true;
}

/** Итог по всем веткам комнаты: одна карточка «что сделано» вместо
 *  десятка строк. Появляется, когда ответила КАЖДАЯ ветка комнаты, и только
 *  один раз на волну: новая ветка (created_at новее свода) снова включит свод. */
function postRoomSummaryIfAllBranchesAnswered(parentId: string, roleId: string): void {
  const branches = db
    .prepare("SELECT id, title, created_at FROM chats WHERE branch_of_chat_id = ? ORDER BY created_at")
    .all(parentId) as Array<{ id: string; title: string; created_at: string }>;
  if (!branches.length) return;
  const newestBranch = branches[branches.length - 1].created_at;
  const existing = db
    .prepare("SELECT created_at FROM chat_messages WHERE chat_id = ? AND text LIKE 'Всё сведено:%' ORDER BY created_at DESC LIMIT 1")
    .get(parentId) as { created_at: string } | undefined;
  if (existing && existing.created_at > newestBranch) return;

  const lines: string[] = [];
  let open = 0;
  branches.forEach((branch, index) => {
    const firstMessage = db
      .prepare("SELECT id FROM chat_messages WHERE chat_id = ? ORDER BY created_at, rowid LIMIT 1")
      .get(branch.id) as { id: string } | undefined;
    const answer = db
      .prepare("SELECT text FROM chat_messages WHERE chat_id = ? AND from_user_id LIKE 'role_%' AND NOT (reply_to_message_id = ? AND text LIKE 'Принял: «%') ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(branch.id, firstMessage?.id ?? "") as { text: string } | undefined;
    const title = branch.title.replace(/^Ветка:\s*/, "");
    if (!answer) {
      open += 1;
      lines.push(index + 1 + ". «" + title + "» — в работе");
      return;
    }
    const firstLine =
      unwrapRoleEnvelope(answer.text)
        .split("\n")
        .map((line) => line.replace(/[#*`>_-]/g, "").trim())
        .find(Boolean) ?? "готово";
    const digest = firstLine.length > 100 ? firstLine.slice(0, 99) + "…" : firstLine;
    lines.push(index + 1 + ". «" + title + "» — " + digest);
  });
  if (open) return;

  const id = uid();
  const text = "Всё сведено: " + branches.length + " " + (branches.length === 1 ? "ветка" : "веток") + ".\n" + lines.join("\n");
  db.prepare("INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id) VALUES (?, ?, ?, 'chat', ?)")
    .run(id, roleId, text, parentId);
  db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(parentId);
  broadcastToUsers(memberIds(parentId), { type: "chat:new", message: loadChatMessage(id) });
}

/** Строка-свод из ветки в основной чат: одна, короткая, без пересказа. */
function mirrorBranchResult(chatId: string, role: RoleName | null, text: string): void {
  const branch = db
    .prepare("SELECT branch_of_chat_id, title FROM chats WHERE id = ?")
    .get(chatId) as { branch_of_chat_id: string | null; title: string | null } | undefined;
  const parentId = branch?.branch_of_chat_id;
  const roleId = roleAccountId(role ?? "builder");
  if (!parentId || !roleId) return;
  if (!shouldMirrorBranchResult(chatId)) return;
  const firstLine =
    text
      .split("\n")
      .map((line) => line.replace(/[#*`>_-]/g, "").trim())
      .find(Boolean) ?? "";
  const digest = firstLine.length > 120 ? firstLine.slice(0, 119) + "…" : firstLine;
  const title = (branch?.title ?? "").replace(/^Ветка:\s*/, "");
  const id = uid();
  db.prepare("INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id) VALUES (?, ?, ?, 'chat', ?)")
    .run(id, roleId, "Ветка «" + title + "» — готово. " + digest, parentId);
  db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(parentId);
  broadcastToUsers(memberIds(parentId), { type: "chat:new", message: loadChatMessage(id) });
}

async function launchRoleReply(
  args: {
    chatId: string; messageId: string; fromUserId: string; text: string; hop: number;
    mode?: ChatWorkMode; idempotencyKey?: string | null; batchMessageIds?: string[];
  },
  role: RoleName,
  selectedSlot: string | null | undefined,
  message: { reply_to_message_id: string | null; recipient_subtask_id: string | null } | undefined,
  waitForReply: boolean,
  previousMessageIds: string[] = [],
): Promise<string | null> {
  const { chatId, text } = args;
  // Role selection may have awaited preparation while the author withdrew.
    if(!db.prepare("SELECT 1 FROM chat_messages WHERE id=? AND chat_id=?").get(args.messageId,chatId))return null;
    selectedSlot = null;
    const accountId = roleAccountId(role);
    if (!accountId) return null;
    // Очередь на (chat_id, role_id): два быстрых сообщения подряд одной
    // роли отвечаются по порядку, контекст сессии не перемешивается.
    //
    // Карточка ebc4d338 (queue): перед постановкой в in-memory очередь
    // обязательно фиксируем durable-лог в chat_message_queue. Без этого
    // рестарт процесса между POST и Pi-ответом съест ход.
    // delivery_id — обычно id сообщения (сохраняет однократность даже
    // при сетевом retry POST). Если клиент прислал свой
    // Idempotency-Key, используем его как deliveryId
    // (HTTP-заголовок `x-delivery-id` или `Idempotency-Key` —
    // клиент контролирует дедуп сам, в т.ч. если messageId ещё
    // не вернулся в ответ). Сообщение же продолжаем привязывать
    // по messageId — это ключ для триггера `reply_to_message_id`
    // и history.
    // Журнал доставки ходов (chat_message_queue) можно выключить тумблером
    // «Журнал доставки ходов чата» (владелец 14.11.2026): тогда ход идёт без
    // durable-записи, fence и идемпотентного повтора. Вызовы ниже работают
    // по id, которого нет, — поэтому вся ветка собирается на месте.
    const journalEnabled = getSetting("chat_delivery_journal_enabled");
    const idempotencyKey = args.idempotencyKey ?? null;
    const deliveryKey = idempotencyKey ?? args.messageId;
    const durableRecord = journalEnabled
      ? recordDurableDelivery({
          chatId,
          roleId: accountId,
          deliveryId: deliveryKey,
          messageId: args.messageId,
          payload: {
            triggerMessageId: args.messageId,
            batchMessageIds:args.batchMessageIds,
            text,
            subtaskId: selectedSlot ?? message?.recipient_subtask_id ?? null,
            hop: args.hop,
            mode: args.mode,
          previousMessageIds,
          },
        })
      : { id: deliveryKey, generation: currentChatGeneration(chatId, accountId), created: true };
    const fenced = (): boolean =>
      journalEnabled && fenceDeliveryIfStale(durableRecord.id, durableRecord.generation);
    const explicitGoal = args.mode === "goal";
    const supersededGoal = (): boolean => {
      if (!explicitGoal) return false;
      const goal = latestChatGoal(chatId);
      if (goal?.role_id === accountId && goal.id === args.messageId &&
          goal.status === "active" && (goal.attempt_id === null || goal.attempt_id === args.messageId)) return false;
      if (journalEnabled) fenceMessageDelivery(durableRecord.id);
      return true;
    };
    const closeDelivery = (ok: boolean): void => {
      if (journalEnabled) completeDurableDelivery(durableRecord.id, ok);
    };
    const retainDelivery = (): void => {
      if (journalEnabled) retainForwardedDelivery(durableRecord.id);
    };
    // Идемпотентный повтор: тот же delivery_id уже в работе. Не
    // дублируем in-memory очередь — это бы создало второй ответ. Но и
    // не молчим: «уже принято» — нормальный сценарий повторной отправки
    // при сетке.
    if (!durableRecord.created) return null;
    if (fenced() || supersededGoal()) return null;
    const delivery=chatExecutionMode(chatId,args.messageId) === "chat" ? "idle"
      : await deliverChatToWork(role,chatId,args.messageId,text,message?.recipient_subtask_id ?? undefined);
    if(!db.prepare("SELECT 1 FROM chat_messages WHERE id=? AND chat_id=?").get(args.messageId,chatId))return null;
    if(delivery!=="idle"){
      // Pending survives a process crash. The recipient's linked reply (or
      // persisted processing of an answer) completes the obligation.
      if(delivery==="busy") messengerAmbiguityNotice(chatId,accountId,args.messageId);
      // Рабочий исполнитель сам подтверждает включение ввода в контекст.
      return null;
    }
    // Перед постановкой в очередь проверяем generation fence: ход
    // мог устареть, пока ждал durable-записи (например, пришёл
    // `/new-session` ровно в этот момент). Если generation уже
    // другая — fence-им до постановки в in-memory очередь, и
    // никакого Pi-вызова не будет.
    if (fenced() || supersededGoal()) return null;
    const replyWork = async () => {
      try {
        const replyId = await deliverAgentReply({
          chatId,
          role,
          triggerMessageId: args.messageId,
          batchMessageIds:args.batchMessageIds,
          subtaskId: selectedSlot ?? undefined,
          hop: args.hop,
          mode: args.mode,
          previousMessageIds,
          supersededGoal,
        });
        // Повторная проверка fence ПОСЛЕ Pi-ответа: пока мы
        // готовили ответ, generation могла измениться (пользователь
        // успел нажать /new-session). Ответ из старого run'а
        // публиковать нельзя — он пойдёт старой сессии.
        // Закрываем ход как superseded и не светится в
        // result: finishDelivery тут уже не вызываем.
        if (fenced()) {
          return null;
        }
        // Pi не выдал ответа (Pi-сбой, общий чат и т.п.) —
        // ход закрываем как failed, чтобы он не висел
        // picked-вечно и попал под recovery / обработку
        // ошибки владельцем.
        const ok = replyId !== null;
        closeDelivery(ok);
        return replyId;
      } catch (error) {
        if(error instanceof MessageForwardedToWork){retainDelivery();if(error.busy)messengerAmbiguityNotice(chatId,accountId,args.messageId);return null;}
        // Pi-исполнение должно было вернуть null и обработать
        // ошибку внутри (deliverAgentReply ловит Pi-сбои и
        // шлёт сообщение «Ой, что-то пошло не так…»), но если
        // что-то пошло не так снаружи — фиксируем failed,
        // чтобы ход не висел picked вечно и попал под
        // следующий recovery-sweep.
        console.warn(
          `[chats] ход ${durableRecord.id} chat=${chatId} role=${role} не закрыт успешно:`,
          error instanceof Error ? error.message : error,
        );
        closeDelivery(false);
        // Context/persistence failures must leave a visible result too.
        try {
          const failureId = uid();
          db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,reply_to_message_id) VALUES(?,?,?,'chat',?,?)")
            .run(failureId, accountId, chatRunFailureText(error), chatId, args.messageId);
          broadcastToUsers(memberIds(chatId), { type: "chat:new", message: loadChatMessage(failureId) });
        } catch {
          console.warn(`[chats] failure notification unavailable chat=${chatId}`);
        }
        return null;
      }
    };
    // Уточнение относится только к текущей паре (чат, роль).
    // Непрочитанный SDK ввод сохраняется в очереди исходного чата.
    const steeringMessage=db.prepare(`${HISTORY_SELECT} WHERE m.id = ?`).get(args.messageId) as HistoryRow | undefined;
    const steeringSource=steeringMessage
      ? steeringSourceFor(chatId,steeringMessage)
      : {from:"владелец",chatId,chatTitle:chatTitleOf(chatId),body:text};
    // Reserve FIFO position synchronously, before awaiting SDK/CLI acceptance.
    // An explicit new goal is a separate turn, not input to an older goal's SDK run.
    const receiptPromise = !explicitGoal && !selectedSlot
      ? offerChatSteering(chatId,accountId,args.messageId,{...steeringSource,executionMode:chatExecutionMode(chatId,args.messageId),workMode:args.mode ?? "work"})
      : Promise.resolve(null);
    // Служебная строка появляется сразу, как только SDK взял ввод: сообщение
    // в работе роли. Ждать конца хода нельзя — строка должна быть видна
    // во время работы, а очередь роли этим ходом занята.
    void receiptPromise.then(receipt=>{
      if(!receipt)return;
      void receipt.delivered.then(taken=>{
        if(taken)traceCoordination(()=>markDeliveredToWork(args.messageId,accountId));
      });
    });
    const queued = enqueueChatReply(chatId,accountId,async () => {
      const receipt=await receiptPromise;
      if (fenced() || supersededGoal()) return null;
      if (!receipt) return replyWork();
      const consumed=await receipt.consumed;
      if (fenced()) return;
      if (!consumed) return replyWork();
      const ok=await receipt.outcome;
      if (!fenced()){
        // A consumed input is not a linked answer to a cross-room question.
        const answered=ok && markCoordinationAnswered(args.messageId,accountId);
        if(ok && hasCoordinationCard(args.messageId,accountId) && !answered)retainDelivery();
        else closeDelivery(ok);
      }
      if (!ok) return null;
      return (db.prepare("SELECT id FROM chat_messages WHERE reply_to_message_id=? AND from_user_id=? ORDER BY rowid DESC LIMIT 1")
        .get(args.messageId,accountId) as {id:string}|undefined)?.id ?? null;
    }, journalEnabled ? {deliveryId:durableRecord.id} : {}).catch(error => {
      console.warn("[chats] clarification delivery failed",error);
      closeDelivery(false);
    });
    if (waitForReply) return queued.then((result) => result ?? null);
    return null;
}

async function dispatchRoleReplies(args: {
  chatId: string;
  messageId: string;
  fromUserId: string;
  text: string;
  hop: number;
  mode?: ChatWorkMode;
  /** HTTP-Idempotency-Key из заголовков POST /messages.
   *  Приоритет над `messageId` как deliveryId — повторная отправка
   *  с тем же ключом даст ровно один durable ход и один Pi-вызов. */
  idempotencyKey?: string | null;
  batchMessageIds?: string[];
}): Promise<void> {
  const { chatId, text } = args;
  const senderRole = roleFromUserId(args.fromUserId);
  const candidates = chatMemberRoles(chatId).filter((r) => r !== senderRole || /\[slot:\s*[a-z][a-z0-9_]{1,63}\]/.test(text));
  if (candidates.length === 0) return;
  if (hermesPilotEnabled(chatId, "hermes")) {
    if (isOwner(args.fromUserId) && !senderRole && candidates.length === 1 && candidates[0] === "hermes")
      await launchRoleReply(args, "hermes", null, undefined, false);
    return;
  }

  const message=db.prepare("SELECT reply_to_message_id,recipient_subtask_id FROM chat_messages WHERE id=? AND chat_id=?").get(args.messageId,chatId) as {reply_to_message_id:string|null;recipient_subtask_id:string|null}|undefined;
  const original=message?.reply_to_message_id ? db.prepare("SELECT from_user_id,reply_to_message_id FROM chat_messages WHERE id=? AND chat_id=?").get(message.reply_to_message_id,chatId) as {from_user_id:string;reply_to_message_id:string|null}|undefined : undefined;
  const authorRole=original ? roleFromUserId(original.from_user_id) : null;
  const mentioned = parseRoleMentions(text).filter((r) => candidates.includes(r));
  // Адресат-слот — сам по себе адресат: роль, которая его держит, и есть
  // адресат. Владелец 02.11.2026: «написать исполнителю» из окна
  // координации — сообщение без «@Роль» в тексте. Слотовый адресат важнее
  // упоминания: он указывает на конкретный шаг, а не на роль вообще.
  let slotRole: RoleName | null = null;
  if (!senderRole && message?.recipient_subtask_id) {
    const slot = db
      .prepare("SELECT agent_id FROM subtasks WHERE id=?")
      .get(message.recipient_subtask_id) as { agent_id: string } | undefined;
    slotRole = slot ? roleFromUserId(slot.agent_id) : null;
  }
  let targets: RoleName[];
  if (args.mode === "plan" && senderRole) return;
  const goalTarget = !senderRole && !!args.fromUserId && isOwner(args.fromUserId) && !isRoleAuthor(args.fromUserId)
    && (args.mode==="goal" || args.mode==="work")
    ? candidates.find(role => {
        const id=roleAccountId(role);
        return !!id && !!chatGoalForOwnerTurn(chatId,id);
      }) : undefined;
  if (goalTarget) {
    targets=[goalTarget];
  } else if (args.mode === "deep_research") {
    // Глубокое исследование ведёт тот, кто в чате и есть: Помощница владельца
    // отвечает САМА своим именем (без передачи исследователю), Исследователь —
    // если Помощницы в чате нет (карточка e11eae7a, пункт 3). Ответ роли
    // никуда не передаётся: роль уже отвечает сама.
    if (senderRole) {
      targets = [];
    } else {
      const allMembers = chatMemberRoles(chatId);
      const mentionedResearch = mentioned.includes("researcher");
      const secretary = allMembers.includes("secretary") ? "secretary" : null;
      const researcher = allMembers.includes("researcher") ? "researcher" : null;
      if (mentionedResearch && researcher) targets = [researcher];
      else if (secretary) targets = [secretary];
      else if (researcher) targets = [researcher];
      else targets = [];
    }
  } else if (senderRole) {
    if (args.hop > MAX_AGENT_HOPS) return;
    // Replies return to the question author once. An answer to that answer
    // remains context unless the role explicitly asks another question via @.
    targets = mentioned.length ? mentioned.slice(0,2)
      : authorRole && !original?.reply_to_message_id && candidates.includes(authorRole) ? [authorRole]
      : hasTwoThreadParticipants(chatId) && candidates.length===1 && !message?.reply_to_message_id ? candidates : [];
  } else if (slotRole && candidates.includes(slotRole)) {
    targets = [slotRole];
  } else if (mentioned.length) {
    targets = mentioned;
  } else if (parseRoleMention(text)) {
    targets = [];
  } else if (hasTwoThreadParticipants(chatId)) {
    // Личный чат — адресация неявная: @ каждый раз бессмысленен, роль
    // отвечает и без него. Правила выбора — единая политика Automatic.
    const decision = await decideAutomatic({
      messageText: text, candidates, sender: senderRole,
      pick: (t, roles) => pickRoleForChat({ messageText: t, memberRoles: roles as RoleName[] }),
    });
    targets = decision.targets;
  } else {
    // Групповой чат: без @ никто не просыпается — сообщение
    // ложится в ленту как контекст (владелец 06.10.2026).
    targets = [];
  }

  for (const role of targets) {
    if(!db.prepare("SELECT 1 FROM chat_messages WHERE id=? AND chat_id=?").get(args.messageId,chatId))return;
    await launchRoleReply(args, role, undefined, message, false);
  }
}

/** Пометка источника уточнения: от кого, из какого чата и что написано. */
function steeringSourceFor(chatId:string,message:HistoryRow):{from:string;chatId:string;chatTitle:string;body:string}{
  return {
    from:message.from_name||message.from_user_id,
    chatId,
    chatTitle:chatTitleOf(chatId),
    body:`${unwrapRoleEnvelope(message.text)}${message.task_id ? "\nКонтекст задачи: "+message.task_id : ""}${message.attachments ? "\n[вложения: "+message.attachments+"]" : ""}`,
  };
}

/** Название чата — чтобы роль видела, откуда пришло уточнение. */
function chatTitleOf(chatId:string):string{
  return (db.prepare("SELECT title FROM chats WHERE id=?").get(chatId) as {title:string}|undefined)?.title??"";
}

/**
 * Способ выполнения сообщения: явный выбор комнаты, а если его нет — «в чате».
 * До 31.10.2026 здесь было исключение для личной комнаты Помощника (всегда
 * «в чате»); владелец его отменил — Помощник тоже умеет работать по карточке.
 */
function effectiveExecutionMode(chatId: string, messageId?: string): ChatExecutionMode {
  return chatExecutionMode(chatId, messageId);
}

/** Роль для явной команды: названная перед вызовом, упомянутая в тексте или единственная в чате. */
function slashTargetRole(
  chatId: string,
  senderId: string,
  slash: SlashInvocation,
  text: string,
): RoleName | null {
  const members = chatMemberRoles(chatId);
  if (slash.role && members.includes(slash.role as RoleName)) return slash.role as RoleName;
  const mentioned = parseRoleMentions(text).find((role) => members.includes(role));
  if (mentioned) return mentioned;
  const others = members.filter((role) => role !== roleFromUserId(senderId));
  return others.length === 1 ? others[0] : null;
}

interface HistoryRow {
  id: string;
  from_user_id: string;
  text: string;
  created_at: string;
  from_name: string | null;
  attachments: string | null;
  recipient_subtask_id: string | null;
  subtask_id: string | null;
  task_id: string | null;
}


function historyLine(row: HistoryRow): string {
  const who = row.from_name || row.from_user_id;
  const files = row.attachments ? ` [вложения: ${row.attachments}]` : "";
  return `- [${row.created_at}] ${who}: ${unwrapRoleEnvelope(row.text)}${files}`;
}

/** Кто в чате — чтобы роль знала, кого можно позвать через @имя.
 *  Формат — чистая функция нового дерева (`chat-core/context/participants.ts`),
 *  данные — через порт (`lib/chatParticipants.ts`). В маршруте нет ни запроса,
 *  ни сборки строки: ровно эту сварку вынимает перенос (01.12.2026). */
function participantsText(chatId: string, selfId: string): string {
  return formatParticipants(
    chatParticipantsReader.membersOf(chatId),
    selfId,
    (roleKey) => titleOfRole(roleKey as RoleName),
  );
}

/** Поднять/продолжить онлайн-сессию Пи для роли, дождаться ответа и
 *  положить его как сообщение от имени role_<role>. Никаких правок
 *  tasks/attempts/agent_state — изоляция по требованию плана.
 *
 *  Вызывается ТОЛЬКО через очередь enqueueChatReply (B5).
 *
 *  Контекст. Первый ход сессии получает инструкцию роли, состав чата и
 *  последние сообщения. Продолжение сессии получает только то, что
 *  написали с прошлого ответа роли: всё прежнее сессия уже помнит. Раньше
 *  каждый ход заново вкладывал инструкцию и 20 сообщений истории — сессия
 *  пухла копиями одного и того же, роль тупела и отвечала медленнее.
 *
 *  Порядок в конце хода: сохранить ответ → разослать `chat:new` с готовым
 *  сообщением → «ход закончен». Клиент меняет живой пузырь на готовый
 *  одним кадром.
 *
 *  Возвращает id сохранённого ответа либо null, если ответа нет. */
type DeliverAgentReplyInput = {
  batchMessageIds?:string[];
  chatId: string;
  role: RoleName;
  triggerMessageId: string;
  subtaskId?: string;
  hop: number;
  mode?: ChatWorkMode;
  previousMessageIds?: string[];
  /** Server-created one-shot result returns to its requesting conversation. */
  chatOnly?: boolean;
  /** Live explicit goals can be replaced while asynchronous context is prepared. */
  supersededGoal?: () => boolean;
};

function deliverAgentReply(args:DeliverAgentReplyInput):Promise<string|null> {
  const work=()=>deliverAgentReplyInner(args);
  if (hermesPilotEnabled(args.chatId,args.role) || externalRuntime(args.role) ||
      chatExecutionMode(args.chatId,args.triggerMessageId)!=="chat") return work();
  return withChatModelRequestScope({chatId:args.chatId,messageId:args.triggerMessageId,role:args.role},work,getSetting("chat_model_requests_per_turn"));
}

/** Детерминированная проверка итогового ответа по фактам хода. Без модели
 *  и без сети: шаги уже лежат в живом ходе, ссылки сверяются двумя
 *  индексными запросами. Ошибка проверки не трогает ни ответ, ни ход. */
function attestFinalAnswer(answer:string,live:LiveTurn,readEvidence?:import("../runtime/sessionReadEvidence.js").SessionReadEvidence) {
  if(!answer) return null;
  try {
    const steps=live.snapshot().items.flatMap(item=>item.kind==="step"
      ? [{tool:item.tool,args:item.args,output:item.output,status:item.status}]
      : []);
    return evaluateAnswer(
      collectAnswerFacts({steps,readEvidence:mergeReadEvidence(readEvidence,live.readEvidence())}),
      answer,
      lookupAnswerReferences(db,answer),
    );
  } catch {
    return null;
  }
}

/** Находки проверки ложатся в уже существующую диагностику чата
 *  (chat_review_attempts): новой таблицы не заводим. Сбой записи не
 *  влияет на ответ. */
function recordAnswerAttestation(
  scope:{chatId:string;roleId:string;sourceId:string},
  result:ReturnType<typeof evaluateAnswer>,
):void {
  if(result.status==="not_applicable")return;
  try {
    writeChatReviewAttempt(
      {...scope,itemId:"answer-attestation",revision:0,reviewId:uid(),provider:null,model:null},
      {attempt:1,elapsedMs:0,status:result.status,diagnostic:result.findings.map(f=>f.reason).join("; ")||`Подтверждённых проверяемых утверждений: ${result.verified}`},
    );
  } catch { /* диагностика необязательна */ }
}

async function deliverAgentReplyInner(args:DeliverAgentReplyInput):Promise<string|null> {
  const { chatId, role } = args;
  const roleUserId = roleAccountId(role);
  if (!roleUserId) {
    console.warn(`[chats] deliverAgentReply: ролевая учётка для ${role} не найдена`);
    return null;
  }
  // Роль могли убрать из чата, пока ход ждал в очереди.
  if (!isMember(chatId, roleUserId)) return null;

  const trigger = db
    .prepare(`${HISTORY_SELECT} WHERE m.id = ?`)
    .get(args.triggerMessageId) as HistoryRow | undefined;
  // Сообщение удалили, пока ход ждал в очереди, — отвечать не на что.
  if (!trigger) return null;
  const triggerTask = trigger.task_id ? `\nКонтекст задачи: ${trigger.task_id}` : "";
  // Хук на вложения (владелец, 21.11.2026): во фразу хода идут готовые
  // пути к файлам на диске, а не только имена — роль не ищет их заново.
  const chatAttachmentRows = (messageId: string): AttachmentRow[] =>
    db.prepare("SELECT file_name, stored_name FROM attachments WHERE chat_message_id = ?").all(messageId) as AttachmentRow[];
  const triggerFiles = attachmentDiskHint(chatAttachmentRows(trigger.id), UPLOAD_DIR);
  let userText = `${trigger.from_name || trigger.from_user_id}: ${unwrapRoleEnvelope(trigger.text)}${triggerTask}${triggerFiles}${(()=>{const line=crossChatNotice(trigger.id,chatId);return line?"\n"+line:"";})()}`;
  if(args.batchMessageIds?.length){
    const parts=args.batchMessageIds.map(id=>db.prepare(`${HISTORY_SELECT} WHERE m.id=? AND m.chat_id=? AND m.from_user_id=?`).get(id,chatId,trigger.from_user_id) as HistoryRow|undefined).filter((m):m is HistoryRow=>Boolean(m));
    userText=parts.map(m=>`${m.from_name||m.from_user_id}: ${unwrapRoleEnvelope(m.text)}${attachmentDiskHint(chatAttachmentRows(m.id), UPLOAD_DIR)}`).join("\n\n");
  }

  const fromOwner = isOwner(trigger.from_user_id);
  const nativeHermes = hermesPilotEnabled(chatId, role);
  const fileChat = !nativeHermes && !externalRuntime(role) && chatExecutionMode(chatId,trigger.id)==="chat";
  const goal = fromOwner && !nativeHermes && (args.mode==="goal" || args.mode==="work")
    ? chatGoalForOwnerTurn(chatId,roleUserId) : null;
  if (nativeHermes && !fromOwner) return null;
  const ordinaryOpenThread = () => Boolean(db.prepare("SELECT 1 FROM chats WHERE id=? AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=chats.id)=2 AND (room_kind IS NULL OR room_kind IN ('personal','dm')) AND closed_at IS NULL AND archived_at IS NULL").get(chatId));
  const prep=goal && goalPreparation(goal.id);
  if(fileChat && goal && prep && prep.phase!=="work"){
    if(!ordinaryOpenThread() || isRoleAuthor(trigger.from_user_id))return null;
    if(goal.status==="waiting" && goal.question_id && questionById(goal.question_id)?.status==="open")return null;
    const generation=currentChatGeneration(chatId,roleUserId);
    const stillCurrent=()=> {
      const current=latestChatGoal(chatId);
      return generation===currentChatGeneration(chatId,roleUserId) && current?.id===goal.id && current.status==="active" &&
        ordinaryOpenThread() && isMember(chatId,roleUserId) &&
        !!db.prepare("SELECT 1 FROM chat_messages WHERE id=? AND chat_id=?").get(trigger.id,chatId);
    };
    if(!stillCurrent())return null;
    const approved=approvedGoalDraft(chatId,roleUserId,goal.id);
    if(approved && prep.phase==="plan"){
      if(!activateApprovedGoal(goal,approved)){
        pauseGoalPreparation(chatId,goal.id,"Не начал работу: в чате уже есть другой незавершённый чек-лист.");
        return null;
      }
    }else{
      const clarification=goalClarificationAnswers(chatId,roleUserId,goal.id);
      let draft=await draftGoalIntake(goal.text,clarification,prep.research);
      if(!stillCurrent())return null;
      if(draft.research && !prep.research){
        if(!setGoalPreparation(goal,"deep_research"))return null;
        // Nested research uses Plan's actual read-only tool restrictions, not
        // standalone deep_research's wider catalogue. No execution tools.
        let research:string;
        try{
          const reply=await startChatRun({chatId,role,roleId:roleUserId,mode:"plan",
            prompt:"Исследование внутри цели. Ничего не меняй. Ответь на исследовательский вопрос фактами со ссылками; если доказательств нет, так и скажи. "+
              JSON.stringify({goal:goal.text,clarification,question:draft.research}),
          });
          research=reply.text.trim();
        }catch{
          pauseGoalPreparation(chatId,goal.id,"Исследование не завершилось. Работу не начал; цель можно продолжить.");
          return null;
        }
        if(!stillCurrent())return null;
        if(!research || !setGoalPreparation(goal,"plan",research.slice(0,6000))){
          pauseGoalPreparation(chatId,goal.id,"Нет результата исследования. Работу не начал.");
          return null;
        }
        draft=await draftGoalIntake(goal.text,clarification,research.slice(0,6000));
        if(!stillCurrent())return null;
      }else if(prep.phase==="deep_research"){
        if(!setGoalPreparation(goal,"plan"))return null;
      }
      const missing=GOAL_FIELDS.filter(key=>draft.fields[key]===null);
      if(!missing.length && !draft.steps.length){
        pauseGoalPreparation(chatId,goal.id,"Не смог подготовить проверяемый план. Работа не началась; цель можно продолжить.");
        return null;
      }
      const question=db.transaction(()=>{
        const row=storeChatClarification(chatId,roleUserId,trigger.id,missing.length?"goal-contract":"goal-approval",false,goal.id,
          missing.length?{fields:missing}:{draft});
        waitForGoalIntake(chatId,roleUserId,goal.id,row.messageId);
        return row;
      })();
      if(question.fresh)broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(question.messageId)});
      return question.messageId;
    }
  }
  const intakeEligible = fileChat && fromOwner && !isRoleAuthor(trigger.from_user_id) &&
    (!args.mode || args.mode==="work") && !goal && !args.chatOnly && !args.batchMessageIds?.length &&
    !triggerFiles && !trigger.task_id && ordinaryOpenThread();
  const folderSearch = intakeEligible && role === "secretary"
    ? parseFolderSearch(unwrapRoleEnvelope(trigger.text)) : null;
  if (folderSearch) {
    const id=await beginFolderSearch({chatId,roleId:roleUserId,ownerId:trigger.from_user_id,triggerId:trigger.id},folderSearch);
    if(id)broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(id)});
    return id;
  }
  const earlier = intakeEligible ? clarifiedChatRequest(chatId,roleUserId,trigger.from_user_id,trigger.id) : null;
  const intakeText = unwrapRoleEnvelope(trigger.text);
  const askBeforeStart = (kind:Parameters<typeof storeChatClarification>[3], geographyRule=false):string => {
    const original = earlier ? earlier.text + (earlier.kind === "workspace" ? "" : "\nУточнение: "+intakeText) : undefined;
    const question=storeChatClarification(chatId,roleUserId,trigger.id,kind,geographyRule,undefined,undefined,original);
    if(question.fresh)broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(question.messageId)});
    return question.messageId;
  };
  const localEventFollowup=!!earlier && isBareLocalEventRequest(earlier.text);
  if (!earlier && intakeEligible && isBareLocalEventRequest(unwrapRoleEnvelope(trigger.text))) {
    const link=db.prepare("SELECT reply_to_message_id FROM chat_messages WHERE id=?").get(trigger.id) as {reply_to_message_id:string|null}|undefined;
    // Unrelated conversation or a remembered home city isn't a destination.
    if(!link?.reply_to_message_id)return askBeforeStart("event-geography");
  }
  let bareGeography = false;
  if (earlier) {
    userText = "Исходный запрос владельца: " + earlier.text + "\nУточнение владельца: " + userText;
  } else if (intakeEligible && isBarePlaceRanking(unwrapRoleEnvelope(trigger.text))) {
    const link=db.prepare("SELECT reply_to_message_id FROM chat_messages WHERE id=?").get(trigger.id) as {reply_to_message_id:string|null}|undefined;
    bareGeography=!link?.reply_to_message_id;
    if(bareGeography && !historyBefore(chatId,trigger.id,1,roleUserId).length)return askBeforeStart("geography",true);
  }
  const activeDelivery=nativeHermes || args.chatOnly || chatExecutionMode(chatId,args.triggerMessageId) === "chat" ? "idle"
    : await deliverChatToWork(role,chatId,args.triggerMessageId,userText,args.subtaskId??trigger.recipient_subtask_id??undefined,undefined,fromOwner);
  if(activeDelivery!=="idle"){
    traceCoordination(()=>updateCoordination(args.triggerMessageId,roleUserId,{status:activeDelivery==="busy"?"busy":"queued",activity:activeDelivery==="busy"?"Выбери рабочий этап адресата":"Ожидает завершения текущего действия",last_activity_at:new Date().toISOString()}));
    throw new MessageForwardedToWork(activeDelivery==="busy");
  }
  let assignedWorkspace: ChatWorkspaceDir | null | undefined;
  const workspaceAnswer = earlier?.kind === "workspace";
  const canAssess = intakeEligible && !localEventFollowup &&
    !intakeText.trim().startsWith("/") && (workspaceAnswer || /\S+\s+\S/u.test(intakeText));
  if (canAssess) {
    const clarificationSettings = db.prepare("SELECT chat_intent_enabled FROM jev_settings WHERE id=1").get() as
      {chat_intent_enabled?:number}|undefined;
    const clarificationEnabled = Boolean(clarificationSettings?.chat_intent_enabled);
    if (workspaceAnswer) {
      // Acknowledge old question cards, but never start another folder-selection loop.
      const answer = (earlier.answer ?? intakeText).trim();
      assignedWorkspace = answer === "Без рабочей папки" ? null : assignedChatWorkspace(chatId,answer);
    } else if (clarificationEnabled && !earlier) {
      const generation=currentChatGeneration(chatId,roleUserId);
      const previous=(historyBefore(chatId,trigger.id,4,roleUserId) as {text:string}[]).reverse().map(row=>unwrapRoleEnvelope(row.text));
      const observation=startObservation("local","chatClarification");
      const assessment=await assessRequiredClarification(intakeText,previous);
      finishObservation(observation,{status:assessment.status==="unavailable"?"error":"ok",reason:assessment.status==="missing"?assessment.kind:assessment.status});
      if(generation!==currentChatGeneration(chatId,roleUserId) || !isMember(chatId,roleUserId) ||
         !ordinaryOpenThread() || !db.prepare("SELECT 1 FROM chat_messages WHERE id=? AND chat_id=?").get(trigger.id,chatId)) return null;
      if(assessment.status==="missing") return askBeforeStart(assessment.kind);
      if(bareGeography && assessment.status==="unavailable")return askBeforeStart("geography",true);
    } else if (bareGeography && !earlier) {
      return askBeforeStart("geography",true);
    }
  } else if(bareGeography && !earlier) {
    return askBeforeStart("geography",true);
  }
  const workspaceInput = assignedWorkspace === undefined ? {} : {assignedWorkspace};
  // The Hermes pilot receives only the owner's text; no role wrapper, project memory or transcript.
  const nativeText = nativeHermes ? (args.batchMessageIds?.length
    ? args.batchMessageIds.map(id => db.prepare("SELECT text FROM chat_messages WHERE id=? AND chat_id=? AND from_user_id=?")
        .get(id,chatId,trigger.from_user_id) as {text:string}|undefined).filter(row => row !== undefined)
        .map(row => unwrapRoleEnvelope(row.text)).join("\n\n")
    : unwrapRoleEnvelope(trigger.text)) : undefined;
  const roleTitle = titleOfRole(role);
  const previousSessionId = nativeHermes ? null : getChatSessionId(chatId, roleUserId);
  const chatProject = (db.prepare(
    "SELECT COALESCE(c.project_id,t.project_id) project_id FROM chats c LEFT JOIN tasks t ON t.id = c.task_id WHERE c.id = ?",
  ).get(chatId) as { project_id?: string | null } | undefined)?.project_id ?? null;
  let staleSession = false;
  let checkpoint: ReturnType<typeof buildCheckpointForChat> | null = null;
  let prompt: string;
  if (nativeHermes) {
    prompt = nativeText ?? "";
  } else {
  // Поколение сессии против текущего поколения пары (чат, роль). Если они
  // разошлись (прерывание владельцем, /new-session) — файл прежней сессии
  // больше не источник правды: продолжать его нельзя, сырая история с
  // прежними размышлениями в новый ход не идёт. Вместо неё — свежая
  // сессия с трёхсекционной выжимкой (карточка 252c400e).
  const currentGeneration = currentChatGeneration(chatId, roleUserId);
  const sessionGeneration = previousSessionId
    ? getChatSessionGeneration(chatId, roleUserId)
    : null;
  // Выжимка прежней работы: три раздела (что было / цель и задача / что выполнить).
  // Размышления модели в неё не попадают (см. chatCheckpoint.ts).
  checkpoint = (() => {
    try {
      // Перенос из прерванной работы того же разговора — он важнее
      // локальной истории ветки: он несёт контекст того, что было сделано.
      const carried = previousSessionId ? takeCarriedCheckpoint(roleUserId, rootChatIdOf(chatId)) : null;
      if (carried) return carried;
      if (sessionGeneration === null || sessionGeneration >= currentGeneration) return null;
      return buildCheckpointForChat({ chatId, roleId: roleUserId });
    } catch (error) {
      console.warn(
        `[chats] выжимка чата не собрана chat=${chatId} role=${role}:`,
        error instanceof Error ? error.message : error,
      );
      return null;
    }
  })();
  const resumePlan = planChatResume({
    savedGeneration: sessionGeneration,
    currentGeneration,
    hasCheckpoint: checkpoint !== null,
  });
  // Перенесённая выжимка — всегда свежий ход: прежняя сессия не продолжается.
  staleSession = resumePlan.mode === "fresh" || (checkpoint !== null && sessionGeneration === null);
  // Без выжимки продолжать нельзя: сырая история запрещена, молчаливый
  // возврат к ней — тоже. Ход не запускаем, владельцу сообщаем почему.
  if (resumePlan.mode === "blocked") {
    console.warn(`[chats] свежий ход без выжимки не запущен chat=${chatId} role=${role}: ${resumePlan.reason}`);
    return null;
  }
  const batchedIDs=new Set(args.batchMessageIds??[]);
  const renderChatInput=(block:string,values:Record<string,string>)=>fileChat || role==="secretary"
    ? roleChatInputData(values,role)
    : renderInstruction(role,block,values);

  if (staleSession && checkpoint) {
    // Свежая сессия: выжимка вместо прежней истории. Дословные уточнения
    // владельца — в userText (он идёт в промпт как есть).
    const roleInstruction = fileChat ? "" : teamStructureText(role);
    prompt = renderChatInput("chat.wrapper",{
      roleInstruction,
      roleTitle,
      role,
      participants: participantsText(chatId, roleUserId),
      history: renderCheckpointPrompt(checkpoint),
      userText,
    });
  }
  else if (previousSessionId) {
    const since = (historySince(chatId, trigger.id, roleUserId, CHAT_AGENT_FOLLOWUP_MESSAGES) as HistoryRow[]).filter(m=>!batchedIDs.has(m.id));
    since.reverse();
    prompt = renderChatInput("chat.followup",{
      roleTitle,
      role,
      history: since.map(historyLine).join("\n") || "(ничего нового)",
      userText,
    });
  } else {
    const inherited = inheritedFrom(sessionIdOfChat(chatId));
    const history = (historyForSessionStart(chatId, trigger.id, CHAT_AGENT_CONTEXT_MESSAGES, roleUserId, inherited) as HistoryRow[]).filter(m=>!batchedIDs.has(m.id));
    for (const previousId of args.previousMessageIds ?? []) {
      const previous = db.prepare(`${HISTORY_SELECT} WHERE m.id=? AND m.chat_id=?`).get(previousId,chatId) as HistoryRow|undefined;
      if (previous && !batchedIDs.has(previous.id) && !history.some((m) => m.id === previous.id)) history.push(previous);
    }
    history.sort((a,b) => String(a.created_at).localeCompare(String(b.created_at)));
    history.reverse();
    const roleInstruction = fileChat ? "" : teamStructureText(role);
    prompt = renderChatInput("chat.wrapper",{
      roleInstruction,
      roleTitle,
      role,
      participants: participantsText(chatId, roleUserId),
      history: history.map(historyLine).join("\n") || "(пусто)",
      userText,
    });
  }

  // Время — в каждый ход: сессия помнит старое, а час уже другой (14.10.2026).
  prompt = (fileChat || role==="secretary" ? JSON.stringify({now:new Date().toISOString(),timezone:"Europe/Moscow",mode:args.mode??"work",execution_mode:chatExecutionMode(chatId,trigger.id),chat_id:chatId,reply_to:trigger.id,
    ...(assignedWorkspace ? {workspace:assignedWorkspace.cwd} : {})}) : clockLine()) + "\n\n" + prompt;

  if(role!=="secretary" && !fileChat){
  prompt += `\nОтвечаешь на сообщение ${trigger.id}; сервер свяжет итоговый текст с этим вопросом. Не отправляй тот же ответ повторно инструментом. Для отдельного нового вопроса коллеге используй taskflow_thread_send(to=…) для нового письма.`;
  prompt += "\nМессенджер: максимум 100 слов. Блок — максимум 50 слов: причина и нужное действие. Материалы сохраняй инструментом doc_write в документах проекта или прикладывай файлом к этому разговору; для этого не нужна карточка задачи. Обращение: адресат, задача, этап и один конкретный вопрос по специализации адресата. Ответ адресуй автору вопроса, без повторного отчёта.";
  }


  }

  if (args.supersededGoal?.()) return null;
  const roleName =
    (db.prepare("SELECT name FROM users WHERE id = ?").get(roleUserId) as
      | { name?: string }
      | undefined)?.name ?? role;

  // «Печатает» (владелец 22.09.2026): ровно то время, пока роль готовит
  // ответ, — от запуска до готового текста или сбоя.
  const typing = (active: boolean, tool?: string) => {
    broadcastToUsers(memberIds(chatId), {
      type: "chats:typing",
      chat_id: chatId,
      user_id: roleUserId,
      name: roleName,
      active,
      ...(tool ? { tool } : {}),
    });
    // Шаг хода виден и в Telegram: та же строка действий правится названием
    // инструмента (владелец 15.11.2026).
    if (tool && isTelegramRoom(chatId)) {
      try { captureTelegramProgress(trigger.id, tool); } catch { /* строка действий необязательна */ }
    }
  };

  // Номер ответа выдаётся ДО хода (27.10.2026): клиент узнаёт его из
  // chats:live:start, ответ ляжет в историю под ним же.
  const plannedReplyId = uid();
  const discussionTrigger = (() => { const authorRole = roleFromUserId(trigger.from_user_id); return !!authorRole && authorRole !== role; })();
  // Единый реестр исполнения (§8): тот же триггер уже исполняется — второй ход
  // не начинаем. Это защита от дубля после перезапуска и от гонки доставок.
  if (activeRun(chatId, trigger.id, roleUserId)) return null;
  const live = startLiveTurn({
    chatId,
    userId: roleUserId,
    name: roleName,
    triggerMessageId: trigger.id,
    messageId: plannedReplyId,
    audience: () => memberIds(chatId),
  });

  if (live.duplicateRun) return null;
  let replyId: string | null = null;
  let replyText = "";
  let reply: { sessionId: string | null; text: string; workNotice?:string;readEvidence?:import("../runtime/sessionReadEvidence.js").SessionReadEvidence } | null = null;
  let failure: unknown = null;
  let phoneFinal: string | undefined;
  let settleDelivery!:(ok:boolean)=>void;
  const deliveryOutcome=new Promise<boolean>(resolve=>{settleDelivery=resolve;});
  let persistedReply=false;
  try {
    typing(true);
    if (isTelegramRoom(chatId)) {
      try { startTelegramStream(trigger.id, () => live.partialText()); } catch { /* Telegram-поток необязателен */ }
    }
  try {
    reply = await startChatRun({
      mode: goal ? "goal" : discussionTrigger ? "discussion" : args.mode,
      ...(goal ? {goalId:goal.id} : {}),
      ...workspaceInput,
      messageId: trigger.id,
      deliveryOutcome,
      chatId,
      role,
      roleId: roleUserId,
      prompt,
      ...(nativeText === undefined ? {} : { hermesNativeText: nativeText }),
      model: nativeHermes
        ? (db.prepare("SELECT model FROM chat_messages WHERE id=?").get(trigger.id) as {model:string|null}|undefined)?.model ?? undefined
        : explicitChatModel(trigger.id, role),
      thinkingLevel: messageThinkingLevel(trigger.id),
      // Свежий ход после прерырования: прежняя сессия не продолжается —
      // стартует новая, с выжимкой в промпте.
      sessionId: staleSession ? undefined : previousSessionId,
      onStep: (tool) => typing(true, tool),
      onEvent: (event) => {
        const item = event as {type?:string;text?:string} | null;
        if (nativeHermes && item?.type === "hermes_public_comment" && typeof item.text === "string") {
          live.injectStatus(item.text);
          return;
        }
        observeDeliveryActivity(chatId,roleUserId,event);
        live.onEvent(event);
      },
      onSkills: (skills) => live.setSkills(skills),
      // «Цель»: промежуточный итог роли сразу ложится в чат отдельным
      // сообщением (владелец 20.10.2026). Без reply_to — иначе клиент
      // принял бы его за конец живого хода.
      onGoalProgress: (text) => {
        const progressId = uid();
        db.prepare("INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id) VALUES (?, ?, ?, 'chat', ?)").run(progressId, roleUserId, text, chatId);
        broadcastToUsers(memberIds(chatId), { type: "chat:new", message: loadChatMessage(progressId) });
      },
    });
    if((reply as {forwarded?:boolean})?.forwarded)throw new MessageForwardedToWork(false);

    const firstAnswer = (reply?.text || "").trim();
    const firstValidation = firstAnswer ? normalizeRoleReplyV1(firstAnswer) : null;
    const phoneAnswer = reply?.workNotice ?? fullerConclusion(firstAnswer, live.conclusionText());
    const rawPhoneMarkdown = fileChat && !goal && args.mode !== "goal" && phoneAnswer.toLowerCase().includes("openui-swift")
      ? structuredOutputText(normalizeRoleReplyV1(phoneAnswer).envelope.output)
      : "";
    const originalMarkdown = normalizePhoneOpenUIReply(rawPhoneMarkdown);
    const phone = inspectPhoneOpenUIReply(originalMarkdown);
    if (originalMarkdown !== rawPhoneMarkdown) {
      console.info("[chats] OpenUI arguments normalized:", { chatId, role, messageId: trigger.id });
    }
    if (phone.errors.length && firstValidation) {
      console.warn("[chats] OpenUI sent for repair:", { chatId, role, errors: phone.errors });
      // Share the existing one-retry budget: never run the generic correction
      // as well. If the second answer still fails, don't persist a broken UI.
      try {
        reply = await startChatRun({
          mode: discussionTrigger ? "discussion" : args.mode,
          messageId: trigger.id,
          deliveryOutcome,
          chatId,
          role,
          roleId: roleUserId,
          ...workspaceInput,
          prompt: phoneOpenUIRepairPrompt(phone.errors),
          model: explicitChatModel(trigger.id, role),
          thinkingLevel: messageThinkingLevel(trigger.id),
          sessionId: reply?.sessionId ?? undefined,
          onStep: (tool) => typing(true, tool),
          onEvent: (event) => { observeDeliveryActivity(chatId,roleUserId,event); live.onEvent(event); },
        });
        const candidate = (reply?.text || "").trim();
        const recoveredMarkdown = structuredOutputText(normalizeRoleReplyV1(candidate).envelope.output);
        phoneFinal = phoneOpenUIFailedReply(originalMarkdown, recoveredMarkdown);
      } catch (error) {
        if ((error as {code?:string})?.code === "CHAT_RUN_CANCELLED" || error instanceof MessageForwardedToWork) throw error;
        phoneFinal = phoneOpenUIFailedReply(originalMarkdown);
      }
    } else if (!reply?.workNotice && !nativeHermes && firstValidation && shouldRetryRoleReply(firstValidation)) {
      const correctionPrompt = roleReplyCorrectionPrompt(firstValidation.validationErrors);
      console.warn("[chats] ответ роли возвращён на однократное исправление:", {
        role,
        chatId,
        validationErrors: firstValidation.validationErrors,
      });
      reply = await startChatRun({
            mode: discussionTrigger ? "discussion" : args.mode,
            messageId: trigger.id,
            deliveryOutcome,
            chatId,
            role,
            roleId: roleUserId,
            ...workspaceInput,
            prompt: correctionPrompt,
            transientFormatRetry: fileChat && !goal && (args.mode ?? "work") === "work" && !roleFromUserId(trigger.from_user_id),
            goalFormatRetryOnly: Boolean(goal || args.mode === "goal"),
            model: explicitChatModel(trigger.id, role),
            thinkingLevel: messageThinkingLevel(trigger.id),
            sessionId: reply?.sessionId ?? undefined,
            onStep: (tool) => typing(true, tool),
            onEvent: (event) => { observeDeliveryActivity(chatId,roleUserId,event); live.onEvent(event); },
            onSkills: (skills) => live.setSkills(skills),
          });
    }
  } catch (error) {
    if(error instanceof MessageForwardedToWork)throw error;
    const salvaged = salvageMarkdownFromJsonParseFailure(error, live.partialText());
    if (salvaged) {
      // JSON.parse упал на markdown: контракт не ослабляем — текст пойдёт в normalizeRoleReplyV1.
      console.warn("[chats] JSON.parse финального ответа: нормализую markdown в конверт", { role, chatId });
      reply = { sessionId: reply?.sessionId ?? null, text: salvaged, readEvidence:reply?.readEvidence };
    } else {
    // Онлайн-сессия не роняет HTTP-запрос, но и молчать нельзя (владелец
    // 27.09.2026): о сорванном ходе в чат ложится сообщение с причиной.
    console.warn(
      `[chats] startChatRun не удался для chat=${chatId} role=${role}:`,
      error instanceof Error ? error.message : error,
      JSON.stringify(live.diagnostics()),
    );
    failure = error;
    }
  }
  const budgetBlock=blockedChatModelRequest();
  if (budgetBlock && (failure as {code?:string}|null)?.code!=="CHAT_RUN_CANCELLED") failure=budgetBlock;
  const partial = live.partialText();
  const cancelled = (failure as { code?: string } | null)?.code === "CHAT_RUN_CANCELLED";
  let storedRoleEnvelope: string | null = null;
  let quickReplies: string[] | null = null;
  // Прерванный ход оставляет след: написанное ролью сохраняется (частичным
  // ответом), а сам факт прерывания помечается stop_reason/partial.
  // Без приписки с разметкой (владелец 20.11.2026): «_Остановлено._» рисовалось
  // сырым текстом с подчёркиваниями. Факт остановки несут stop_reason/partial,
  // а клиент показывает «Ответ прерван, сохранён частично»; пустой ответ — словом.
  replyText = cancelled
    ? cancelledReplyText(partial)
    : failure
      ? failedReplyText(partial, chatRunFailureText(failure))
      : "";

  let textMovedToMessage=false;
  if (!cancelled && !failure) {
    const { answer, precedingText } = selectChatReply(
      reply?.workNotice ? live.visibleReplyText() || partial : live.conclusionText() || partial,
      phoneFinal ?? reply?.text ?? "",
      reply?.workNotice,
    );
    let rawAnswer = phoneFinal ?? answer;
    // Covers salvage and a phone block introduced only by generic JSON repair.
    if (rawAnswer !== phoneFinal && fileChat && !goal && args.mode !== "goal" && rawAnswer.toLowerCase().includes("openui-swift")) {
      const parsed = normalizeRoleReplyV1(rawAnswer);
      const original = structuredOutputText(parsed.envelope.output);
      const markdown = normalizePhoneOpenUIReply(original);
      if (inspectPhoneOpenUIReply(markdown).errors.length) rawAnswer = phoneOpenUIFailedReply(markdown);
      else if (markdown !== original) rawAnswer = markdown;
    }
    if (rawAnswer) {
      let normalized = normalizeRoleReplyV1(rawAnswer);
      if (shouldRetryRoleReply(normalized)) {
        console.warn("[chats] повторный ответ роли нормализован в fallback JSON v1:", {
          role,
          chatId,
          validationErrors: normalized.validationErrors,
        });
        normalized = exhaustedRoleReplyFallback(normalized);
      }
      // Разбор идёт и по отчёту: строка `БЫСТРО:` бывает внутри `report.sections`,
      // а не только в обычном блоке `text` (владелец 28.10.2026 — у отчёта
      // кнопки показывались простым текстом).
      const withReplies = pullQuickReplies(
        normalized.envelope.output.map((block) => (
          typeof block.text === "string" ? { ...block, text: normalizeWidgetBlocks(block.text) } : block
        )),
      );
      normalized.envelope.output = neutralizeBlockedPhoneCardOutput(withReplies.output);
      quickReplies = live.quickReplies() ?? withReplies.replies;
      if (precedingText) {
        normalized.envelope.output.unshift({ type: "text", text: precedingText });
        textMovedToMessage=true;
      }
      const finalAnswer = structuredOutputText(normalized.envelope.output).trim();
      // Проверка идёт после того, как ответ готов, и ничего в нём не меняет:
      // находки только дописываются плашкой, сам ответ сохраняется как обычно.
      let attestation = attestFinalAnswer(finalAnswer, live, reply?.readEvidence);
      // Процедурные отклонения — наблюдение после результата, а не запрет сдачи.
      let deviations:string[]=[];
      try { deviations=chatPlanProcedureFindings(chatId,roleUserId,trigger.id); } catch { /* проверка не блокирует ответ */ }
      if(deviations.length){
        const findings=deviations.map(reason=>({rule:"plan-procedure" as const,reason}));
        attestation={findings:[...(attestation?.findings??[]),...findings],verified:attestation?.verified??0,status:"REWORK"};
      }
      if(attestation&&attestation.status!=="not_applicable"){
        const lines=attestation.findings.map(finding=>finding.reason);
        if(!lines.length)lines.push(`Подтверждённых проверяемых утверждений: ${attestation.verified}. Это не оценка всего ответа.`);
        normalized.envelope.output.push({
          type:"text",
          text:LiveTurn.attestationStampProgram(lines,attestation.status),
        });
        recordAnswerAttestation({chatId,roleId:roleUserId,sourceId:trigger.id},attestation);
      }
      storedRoleEnvelope = JSON.stringify(normalized.envelope);
      replyText = structuredOutputText(normalized.envelope.output).trim();
    }
  }

  // Нового ответа в этом ходе не было, и своего текста тоже нет: молчим.
  // Раньше сюда подставлялся прошлый ответ модели — в ленту ложилась его
  // копия (чат 8b8c2624, 30.11.2026: три одинаковых сообщения по 696 символов,
  // md5 0ce6414b…). Говорить при этом «ход завершился без текста» нельзя:
  // это не сбой, а служебное пробуждение, на которое отвечать нечем.
  if (!replyText && !failure && !cancelled && !partial
      && (reply as { freshAnswer?: boolean } | null)?.freshAnswer === false) {
    return null;
  }

  // A terminal run must leave a visible result even if the provider returned no final text.
  if (!replyText && !failure) {
    // Пустой ответ модели (21.10.2026): молчание с известной причиной —
    // говорим ею, а не «ход завершился без текста».
    const emptyReason = live.emptyAnswerReason();
    if (emptyReason) {
      failure = Object.assign(new Error(emptyReason), { code: "CHAT_RUN_EMPTY_ANSWER" });
      replyText = chatRunFailureText(failure);
    } else {
      replyText = partial || "Ход завершился без текста ответа. Отправьте сообщение ещё раз.";
      if (!partial) failure = Object.assign(new Error("модель завершила ход без текста ответа"), { code: "CHAT_RUN_EMPTY" });
    }
  }
  // Навыки хода дописывает сервер: строку видит любой клиент, правок в
  // приложении не нужно (владелец 10.11.2026). Заголовки — по-русски.
  if (replyText && !failure && !cancelled) {
    const turnSkills = live.usedSkills();
    if (turnSkills.length) {
      // Пометка идёт в оба вида ответа по отдельности: конверт v1
      // дополняется блоком в output и остаётся конвертом, а в
      // role_envelope_json не попадает строка-текст вместо разметки.
      // Раньше пометка, дописанная к тексту, затирала конверт (20.11.2026).
      replyText = appendSkillsNote(replyText, turnSkills, false);
      if (storedRoleEnvelope) storedRoleEnvelope = appendSkillsNote(storedRoleEnvelope, turnSkills, true);
    }
  }
  replyText = neutralizeBlockedPhoneCards(replyText);
  if (!failure && !cancelled) live.replaceFinalText(replyText);
  // Провод v1 того же ответа (runtime/chatV1Live.ts): при сбое или отмене
  // сообщение закрывается ошибкой с причиной, а не «готовым» кадром.
  if (failure || cancelled) live.markV1Failure(chatRunStopReason(Boolean(cancelled), failure) ?? "error");
  const steps: SavedSteps | null = live.finish({ deferAnnounce: true, textMovedToMessage });

  // Ответ пользователя остаётся без потери: валидный JSON v1 сохраняем
  // структурированным, а plain/invalid ответ — без изменений внутри text-блока.
  if (replyText) {
    // Глубокое исследование обязано оставить документ с выводами (D4
    // карточки e11eae7a). Если роль сама не записала документ, сервер
    // сохраняет её ответ как документ и прикладывает ссылку в чате.
    // Режим «Исследование»: меньше трёх источников — ответ помечается как неполный
    // (MODE_SPEC.deep_research.requiresSources, server/src/runtime/chatWorkMode.ts).
    if (args.mode === "deep_research" && !failure && !cancelled && !researchSources(replyText).ok) {
      replyText = `${replyText}\n\n${RESEARCH_NO_SOURCES_WARNING}`;
    }
    const researchDoc = args.mode === "deep_research" && !failure && !cancelled
      ? ensureResearchDocument({
          roleUserId,
          text: replyText,
          sinceIso: trigger.created_at ?? new Date().toISOString(),
          taskId: trigger.task_id ?? null,
          projectId: chatProject,
        })
      : null;
    const prepared=preparedReportMaterials(chatId,roleUserId,trigger.id);
    let overflow: import("../lib/chatReportMaterials.js").ChatMaterial[]=[];
    if(prepared.length){
      const envelope=storedRoleEnvelope ? JSON.parse(storedRoleEnvelope) : normalizeRoleReplyV1(replyText).envelope;
      if(failure){envelope.ok=false;envelope.error={code:"tool_error",message:replyText,retryable:false};}
      const compacted=compactChatReportMaterials(envelope,prepared);
      storedRoleEnvelope=JSON.stringify(compacted.envelope);
      overflow=compacted.overflow;
    }
    // Номер строки берём у живого хода: он же идентификатор сообщения v1,
    // иначе поток и история разошлись бы на два разных сообщения.
    replyId = live.v1MessageId() ?? plannedReplyId;
    // Артефакты остаются вложениями чата. В базу знаний материал кладётся только явным сохранением.
    // Прерванный ответ помечается явно: stop_reason — почему ответ прерван,
    // partial — что ответ сохранён частично (карточка 252c400e, §2.1).
    const stopReason = chatRunStopReason(Boolean(cancelled), failure);
    // Ответ поднят служебной подсказкой сторожа, а не владельцем: клиент
    // покажет его служебной строкой (владелец 16.11.2026).
    const serviceTurn = (reply as { serviceTurn?: boolean } | null)?.serviceTurn ? "watchdog" : null;
    // Связь в ленте ведёт только в свою комнату (владелец 01.12.2026). Строка
    // очереди может ссылаться на ответ коллеги из треда ролей — это законное
    // пробуждение, но `reply_to` на чужое сообщение клиенту не показать.
    const triggerChatId = (db.prepare("SELECT chat_id FROM chat_messages WHERE id = ?").get(trigger.id) as
      | { chat_id: string }
      | undefined)?.chat_id ?? chatId;
    const replyToId = replyTarget(chatId, { id: trigger.id, chatId: triggerChatId });
    db.prepare(
      `INSERT INTO chat_messages (id, from_user_id, text, role_envelope_json, channel, chat_id, quick_replies, steps, reply_to_message_id,task_id,subtask_id,recipient_subtask_id,stop_reason,partial,service_turn)
       VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(replyId, roleUserId, replyText, storedRoleEnvelope, chatId, quickReplies ? JSON.stringify(quickReplies) : null, steps ? JSON.stringify(trimThinkingItems(steps)) : null,replyToId,null,null,trigger.subtask_id ?? null,stopReason,cancelled ? 1 : 0,serviceTurn);
    db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(chatId);
    // Как шла работа (владелец 19.11.2026): считаем разбор один раз здесь и
    // храним рядом с ответом — история чатов его не пересчитывает. Чистый
    // короткий ход даёт null, и под ответом ничего не появляется.
    saveTurnReview(
      replyId,
      analyzeTurn({
        audits: auditsForRun(live.turnId),
        requestCalls: live.requestCalls?.length ? live.requestCalls : undefined,
        steps: steps as { duration_ms?: number; items?: Array<{ kind?: string; tool?: string; status?: string }> } | null,
        ok: !failure && !cancelled,
      }),
    );
    // answerChatId: ответ лег в этой комнате — если карточка тут же,
    // текст в неё не копируем (иначе дубль), если карточка в другой
    // комнате (обращение роли к роли) — копируем, иначе итог негде увидеть.
    traceCoordination(()=>coordinationAnswered(trigger.id,roleUserId,replyText,!!failure,chatId));
    // Фоновая ветка Помощника использует синтетический question_id, а не id
    // сообщения-триггера. Закрываем её карточку отдельно и будим родительский
    // чат результатом; иначе карточка навсегда остаётся «ожидание событий».
    traceCoordination(()=>completeSecretaryBranch(chatId,replyText,!!failure,cancelled));
    // Живой черновик закрыт итоговым сообщением: текст уже в истории,
    // страховка больше не нужна (владелец 31.10.2026).
    markLiveDraftSaved(live.turnId, replyId);
    broadcastToUsers(memberIds(chatId), { type: "chat:new", message: loadChatMessage(replyId) });
    // Ответ роли в комнате Помощника, пришедший из Telegram, уходит обратно в
    // Telegram. Раньше captureTelegramFinal вызывался только в POST /messages
    // (клиент), а живой ход роли пишет сообщение прямо в БД — и владелец не
    // получал ответа в Telegram вовсе.
    if (isTelegramRoom(chatId)) {
      try { captureTelegramFinal(replyId); } catch (error) { console.warn("[telegram] финал не ушёл:", error); }
    }
    for(const material of overflow){
      const materialId=uid();
      const card={type:"card",title:material.title,link:{title:"Открыть материал",url:material.ref}};
      db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,reply_to_message_id) VALUES(?,?,?,'chat',?,?)")
        .run(materialId,roleUserId,"\`\`\`widget\n"+JSON.stringify(card)+"\n\`\`\`",chatId,trigger.id);
      broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(materialId)});
    }
    if(researchDoc){
      const docId=uid();
      const card={type:"card",title:researchDoc.document.title,link:{title:"Открыть документ с выводами",url:researchDoc.document.ref}};
      db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,reply_to_message_id) VALUES(?,?,?,'chat',?,?)")
        .run(docId,roleUserId,"\`\`\`widget\n"+JSON.stringify(card)+"\n\`\`\`",chatId,replyId);
      broadcastToUsers(memberIds(chatId),{type:"chat:new",message:loadChatMessage(docId)});
    }
    persistedReply=!failure;
    if (persistedReply && checkpoint) acknowledgeCarriedCheckpoint(roleUserId, rootChatIdOf(chatId), checkpoint);
  }
  } finally {
    // Коммиты хода ложатся под сохранённый ответ (владелец 19.11.2026).
    // Пишем и при сбое/отмене — коммит, сделанный до сбоя, всё равно коммит
    // этого хода. Нет сообщения (ход не дошёл до сохранения) — коммиты
    // остаются за ходом без message_id.
    try {
      await finishTurnCommits(`chat:${trigger.id}`, replyId, {
        chatId,
        taskId: null,
      });
    } catch (error) {
      console.warn("[chats] коммиты хода не записались:", String(error).slice(0, 200));
    }
    settleDelivery(persistedReply);
    live.finish({ deferAnnounce: true });
    live.announceEnd(replyId);
    typing(false);
  }

  // Передача слова коллеге по чату: роль позвала кого-то через @имя.
  if (replyId && !failure) {
    try {
      await dispatchRoleReplies({
        chatId,
        messageId: replyId,
        fromUserId: roleUserId,
        text: replyText,
        hop: args.hop + 1,
        mode: args.mode,
        // При передаче слова клиентского ключа уже нет; на
        // стороне сервера используем replyId, чтобы сеть
        // дублей между Pi-ретраями не плодила Pi.
        idempotencyKey: replyId,
      });
    } catch (error) {
      console.warn(
        `[chats] передача слова не удалась для chat=${chatId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  return failure ? null : replyId;
}

/** Тестовая утилита: сбросить кэш эмбеддингов ролей. Используется в
 *  тестах после подмены role_embeddings в БД. В проде не нужна —
 *  таблица меняется только руками через seed-скрипт. */
export function _resetChatRolePickerForTests(): void {
  roleEmbeddingCache.clear();
}
