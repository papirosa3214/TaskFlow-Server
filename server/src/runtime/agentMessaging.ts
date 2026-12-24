import { ensureDirectRoom, ensurePersonalRoom } from "../lib/chatRooms.js";
import { postToRoleSession, startRoleSessionDelivery } from "./roleCrossSessionMessage.js";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import db from "../db.js";
import { getTaskForRead } from "../access.js";
import { roleUserId } from "../roleRouting.js";
import { composeLayer, registerInstructionBlock } from "../lib/roleContextResolver.js";
import { unknownAddresseeMessage } from "../lib/addresseeHint.js";
import { asRole, asText, ToolError, listActiveInProcessRuns } from "./inProcessRun.js";
import { injectLiveStatus } from "./chatLiveTurn.js";

const ownerAccountId = () => (db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY id LIMIT 1").get() as {id:string}|undefined)?.id;

type Context = { taskId?: string; subtaskId?: string; chatId?: string; messageId?:string };

/**
 * Сообщение коллеге — обычный текст, а не JSON-конверт ответа роли.
 *
 * Владелец 06.11.2026: в чат приходил сырой конверт
 * (`{"schema_version":1,"ok":true,"output":[{"type":"report"…`) — роль клала
 * свой финальный отчёт в taskflow_thread_send, а там, в
 * отличие от финального ответа хода, валидатора не было. Инструмент отказывает,
 * и модель переписывает сообщение.
 *
 * Конвертом считается текст, который (после снятия блока кода) начинается с
 * `{` и несёт ключи конверта: `schema_version`, либо `ok` вместе с `output`.
 * Скобки внутри обычной фразы не мешают.
 */
export function roleEnvelopeMessageError(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const body = text.trim().replace(/^```[a-zA-Z]*\s*/, "");
  if (!body.startsWith("{")) return null;
  const hasVersion = /"schema_version"\s*:/.test(body);
  const hasOkOutput = /"ok"\s*:/.test(body) && /"output"\s*:/.test(body);
  if (!hasVersion && !hasOkOutput) return null;
  return "Сообщение коллеге отправляется обычным текстом, а не JSON-конвертом ответа (schema_version/ok/output). " +
    "Перепиши суть своими словами — кратко, как написал бы человеку, — и отправь снова. " +
    "Финальный отчёт в JSON-конверте — только в финальном ответе хода.";
}
const optional = (description: string) => Type.Optional(Type.String({ description }));

/** One messenger for both working and conversational roles; all writes use the ordinary chat route. */
export function agentMessagingTools(role: string, context: Context = {}) {
  let sentCount = 0;
  const senderId = roleUserId(role);
  const tool = (name: string, description: string, parameters: any, execute: (p: any) => Promise<unknown>) => {
    const key = "tool.runtime." + name;
    registerInstructionBlock({key,title:name,group:"Возможности",scope:"command",modes:["work","resume","reply","review","subtask"],sourceKind:"code",originRef:"agentMessaging.ts:"+name,readOnly:false},description);
    return defineTool({name,label:name,description:composeLayer(role,key)?.effective ?? description,parameters,
      execute:async (_id: string,p: any) => {
        // До любой доставки: и в чат, и прямо в сессию работающего коллеги.
        const envelopeError = roleEnvelopeMessageError(p?.text);
        if (envelopeError) throw new ToolError(envelopeError);
        return asText(await execute(p));
      }} as any);
  };
  const write = async (chatId: string, body: Record<string, unknown>) => {
    if (sentCount >= 4) throw new ToolError("Лимит 4 сообщений за ход исчерпан; продолжи работу или зафиксируй препятствие");
    const result = await asRole(role,"POST",`/api/threads/${chatId}/messages`,{...body,work_mode:"work",coordination_parent_message_id:body.reply_to_message_id??context.messageId});
    sentCount++;
    return {id:result.message.id,chat_id:chatId,отправлено:result.message.text};
  };
  // Владелец 29.11.2026: вопрос коллеге идёт в постоянный тред пары
  // (room_kind='dm'), личный чат адресата остаётся только для владельца.
  const directChat = (recipientId: string) => recipientId===ownerAccountId() ? (ensurePersonalRoom(senderId) ?? ensureDirectRoom(senderId,recipientId)) : ensurePersonalRoom(recipientId) ?? ensureDirectRoom(senderId,recipientId);
  return [
    tool("taskflow_thread_send","Написать в тред: новое письмо коллеге (to) или ответ на конкретное сообщение (reply_to — id из taskflow_chat_read); to и reply_to взаимоисключающие, а chat_id/task_id/slot_key относятся только к новому письму. Без chat_id письмо коллеге уходит в постоянный тред пары: в группе адресный вызов добавляет @, в личке @ не нужен; всем — контекст группы, без автоматического вызова всех. Работающий коллега получает вопрос в свою сессию; свободный отвечает разговорным ходом. chat_id задаёт конкретную группу, task_id — контекст задачи; slot_key нужен при нескольких этапах адресата. Максимум 4 сообщения за ход.",Type.Object({text:Type.String(),to:optional("Кому: имя, id или role_key; всем — контекст группы"),reply_to:optional("id сообщения, на которое отвечаешь (из taskflow_chat_read)"),chat_id:optional("Личный или групповой чат"),task_id:optional("Контекст задачи")}),async p=>{
      // Один инструмент на два действия (канон владельца 02.12.2026): новое
      // письмо коллеге — `to`, ответ на конкретное сообщение — `reply_to`.
      // До этого были taskflow_chat_send и taskflow_chat_reply, и роли путали,
      // куда писать. `message_id` принимаем как прежнее имя reply_to: подсказки
      // прошлых сессий и внешние агенты ещё могут его прислать.
      const replyTo=String(p.reply_to||p.message_id||"").trim();
      const addressee=String(p.to??"").trim();
      if(replyTo&&addressee) throw new ToolError("Укажи одно: to — новое письмо коллеге, либо reply_to — ответ на сообщение");
      if(replyTo){
        const original=db.prepare("SELECT m.*,u.role_key,u.name FROM chat_messages m JOIN users u ON u.id=m.from_user_id WHERE m.id=? AND m.chat_id IS NOT NULL").get(replyTo) as any;
        if(!original) throw new ToolError("Сообщение не найдено");
        await asRole(role,"GET",`/api/threads/${original.chat_id}`);
        if(original.from_user_id===senderId) throw new ToolError("Не отвечай сам себе");
        // Правило R132 (владелец 19.11.2026): короткий комментарий по ходу —
        // текстовый пункт ВНУТРИ текущего хода, а не отдельная строка ленты.
        // Три реплики подряд читались владельцем как три ответа вместо одного
        // хода. Строку создаём только когда живого хода этой роли в этом чате
        // нет: тогда это настоящий ответ коллеге.
        const text=String(p.text);
        if(sentCount>=4) throw new ToolError("Лимит 4 сообщений за ход исчерпан; продолжи работу или зафиксируй препятствие");
        if(injectLiveStatus(original.chat_id,senderId,text)){
          sentCount++;
          return {id:original.id,chat_id:original.chat_id,отправлено:text};
        }
        return write(original.chat_id,{text,task_id:original.task_id,subtask_id:context.subtaskId,recipient_subtask_id:original.subtask_id,reply_to_message_id:original.id});
      }
      if(!addressee) throw new ToolError("Укажи адресата (to) или сообщение, на которое отвечаешь (reply_to)");
      const raw=addressee.toLowerCase();
      const all=["all","всем","*"].includes(raw);
      const agents=await asRole(role,"GET","/api/agents") as any[];
      const recipient=all ? null : agents.find(a=>[a.id,a.name,a.role_key].some(v=>String(v??"").trim().toLowerCase()===raw));
      if(!all && (!recipient || recipient.archived)) throw new ToolError(unknownAddresseeMessage(addressee, agents.filter(a=>!a.archived)));
      if(recipient?.id===senderId) throw new ToolError("Не адресуй сообщение самому себе");
      const taskId=p.task_id??context.taskId;
      if(taskId){
        await asRole(role,"GET",`/api/tasks/${taskId}`);
        if(recipient && !getTaskForRead(taskId,recipient.id)) throw new ToolError("Адресату недоступен контекст этой задачи");
      }
      let chatId=p.chat_id;
      if (!chatId && all) chatId = context.chatId || undefined;
      if (!chatId && all) throw new ToolError("Для сообщения всем выбери созданную владельцем комнату (chat_id).");
      // Владелец 21.10.2026: если коллега уже участник чата, где идёт ход, —
      // говорим здесь же, при всех (в группе с @). В личку — только когда в
      // этом чате его нет: «завёл группу и сказал решать — решайте в ней».
      const sameSession=!!recipient && !!context.chatId && !!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(context.chatId,recipient.id);
      if(!chatId && sameSession) chatId=context.chatId;
      const recipientRole=recipient?.role_key;
          if(!chatId && recipient && recipient.id!==ownerAccountId()){
        // Адресат работает на нескольких этапах — адресовать нельзя:
        // вопрос ушёл бы непонятно куда (те же правила, что и раньше).
        if(recipientRole && listActiveInProcessRuns().filter(run=>run.role===recipientRole).length>1)
          throw new ToolError("У адресата несколько работающих этапов; используй тему задачи и slot_key");
        if(p.slot_key) throw new ToolError("slot_key задаётся в теме задачи");
        // Сессия отправителя: его личка (постоянная) — в ней живёт карточка.
        //
        // Именно `||`, а не `??`: набор инструментов роли на задаче собирается
        // без чата, и каталог кладёт туда ПУСТУЮ строку вместо отсутствия
        // (`roleToolCatalog.ts`: `chatId: input.chatId ?? ""`). При `??` пустая
        // строка проходила дальше, и роль получала «Нет сессии отправителя для
        // обращения» — то есть роль, работающая на задаче, не могла обратиться
        // ни к кому вне своего плана (заход qa к исследователю, 02.11.2026).
        const senderSession=context.chatId||ensurePersonalRoom(senderId);
        if(!senderSession) throw new ToolError("Нет сессии отправителя для обращения");
        if(sentCount>=4) throw new ToolError("Лимит 4 сообщений за ход исчерпан; продолжи работу или зафиксируй препятствие");
        const posted=postToRoleSession({
          senderId, senderChatId:senderSession, recipientId:recipient.id, text:String(p.text),
        });
        sentCount++;
        // Исчерпан лимит обмена в треде — письмо легло, но ход не поднимаем.
        if(posted.woken)
          void startRoleSessionDelivery({roomId:posted.roomId, recipientId:recipient.id, queueRowId:posted.queueRowId})
            .catch(error=>console.warn("[agent-messaging] ход адресата не поднялся:",error));
        return {id:posted.questionId,chat_id:posted.roomId,отправлено:String(p.text)};
      }
      if(!chatId && recipient) chatId=directChat(recipient.id);
      const chat=(await asRole(role,"GET",`/api/threads/${chatId}`)).chat;
      if(recipient && !chat.members.some((m:any)=>m.id===recipient.id)) throw new ToolError("Адресат не участвует в этом чате");
      if(recipientRole && listActiveInProcessRuns().filter(run=>run.role===recipientRole).length>1)
        throw new ToolError("У адресата несколько работающих этапов");
      // Роль уже обратилась к адресату сама («@Разработчик» или «@builder») —
      // второй раз не добавляем, иначе в чате «@builder @Разработчик» (21.10.2026).
      const body=String(p.text), lowered=body.toLowerCase();
      const alreadyAddressed=!!recipientRole && [recipientRole,String(recipient?.name??"")].some(n=>n && lowered.includes("@"+n.toLowerCase()));
      const text=chat.members.length!==2 && recipientRole && !alreadyAddressed ? `@${recipientRole} ${body}` : body;
      return write(chatId,{text,task_id:taskId,subtask_id:context.subtaskId});
    }),
    tool("taskflow_chat_read","Прочитать личный или групповой чат ИЛИ найти сообщения по словам. Без query — последние сообщения чата и child_sessions: дочерние сессии этого чата, включая архивные, с состоянием и вопросом. Открывай child по chat_id тем же инструментом. С query — поиск по СЫРЫМ сообщениям всех чатов, где ты участник (или одного chat_id): возвращает message_id, автора, дату и цитату, без пересказа. author=owner|role сужает до владельца или до ролей, since/until — границы по времени (YYYY-MM-DD). chat_id — конкретная переписка; без него список доступных чатов. Возвращает id сообщений для taskflow_thread_send(reply_to=…).",Type.Object({chat_id:optional("Чат"),task_id:optional("Задача"),include_closed:Type.Optional(Type.Boolean({description:"Показать и закрытые сессии"})),query:optional("Что искать в тексте сообщений (2+ символа)"),author:optional("owner — только владелец, role — только роли"),since:optional("С какого времени, YYYY-MM-DD"),until:optional("По какое время, YYYY-MM-DD"),limit:Type.Optional(Type.Integer({minimum:1,maximum:100}))}),async p=>{
      const chatId=p.chat_id??context.chatId;
      // Поиск по сырым сообщениям (владелец 02.12.2026): та же переписка, но
      // вопрос «где это было сказано», а не «что было последним». Отдельного
      // инструмента нет намеренно — иначе роли начнут путать два чтения.
      if (p.query && String(p.query).trim().length >= 2) {
        const params = new URLSearchParams({ q: String(p.query).trim(), limit: String(Math.max(1, Math.min(50, p.limit ?? 20))) });
        if (p.chat_id) params.set("chat_id", p.chat_id);
        if (p.author === "owner" || p.author === "role") params.set("author", p.author);
        if (p.since) params.set("since", String(p.since));
        if (p.until) params.set("until", String(p.until));
        const found = await asRole(role, "GET", `/api/threads/messages/search?${params.toString()}`) as any;
        return { найдено: (found.hits ?? []).length, hits: found.hits ?? [], подсказка: "Это цитаты из переписки, не пересказ. Полный текст сообщения — по message_id." };
      }
      if(chatId){
        const history=await asRole(role,"GET",`/api/threads/${chatId}/messages`);
        // Историю сначала читает штатный API с проверкой членства. Дочерние
        // доступны только той же роли-участнику, включая завершённые.
        const children=db.prepare(`SELECT c.id AS chat_id, 'sess:' || c.id AS session_id,
          c.title,c.call_role_id AS role_id,c.call_state AS state,c.created_at,c.archived_at,
          (SELECT text FROM chat_messages WHERE chat_id=c.id ORDER BY rowid LIMIT 1) AS question
          FROM chats c JOIN chat_members member ON member.chat_id=c.id AND member.member_id=?
          WHERE COALESCE(c.parent_chat_id,c.branch_of_chat_id)=? AND c.call_role_id IS NOT NULL
          ORDER BY c.created_at DESC,c.rowid DESC LIMIT 30`).all(senderId,chatId);
        return {messages:history.messages.slice(-Math.max(1,Math.min(100,p.limit??20))),child_sessions:children};
      }
      const list=await asRole(role,"GET",p.include_closed?"/api/threads?include_closed=1":"/api/threads");
      return p.task_id ? {chats:list.chats.filter((c:any)=>c.task_id===p.task_id)} : list;
    }),
    tool("taskflow_checklist_state","Что владелец отметил в виджетах checklist этого чата: подпись пункта, ключ и done. chat_id — переписка (без него текущий чат хода); only_done — только отмеченные. Отвечай по подписям пунктов: они соответствуют задачам, которые владелец закрывает.",Type.Object({chat_id:optional("Чат"),only_done:Type.Optional(Type.Boolean({description:"Только отмеченные пункты"}))}),async p=>{
      const chatId=p.chat_id??context.chatId;
      if(!chatId) throw new ToolError("Укажи chat_id: операция читает отметки конкретного чата");
      const data=await asRole(role,"GET",`/api/threads/${chatId}/checklist${p.only_done?"?only_done=1":""}`) as any;
      const messages:any[]=data.checklists??[];
      let done=0,total=0;
      const list=messages.map(m=>({message_id:m.message_id,task_id:m.task_id,widgets:m.widgets.map((w:any)=>({widget_key:w.widget_key,title:w.title,items:w.items.map((i:any)=>{total++;if(i.done)done++;return {item_key:i.key,label:i.label,done:Boolean(i.done)};})}))}));
      if(!messages.length) return {отмечено:0,всего:0,пункты:[],подсказка:"В этом чате пока никто не отмечал пункты checklist-виджетов"};
      return {отмечено:done,всего:total,сообщения:list};
    }),
    // Уборка чатов и тем задач (владелец 22.10.2026): «согласуй инструменты
    // у сервера и в каталоге, чтобы они все там были». До этого сервер умел
    // закрывать и убирать чат, а роли видели в каталоге только чтение и ответ —
    // и лезли в taskflow.db руками.
    tool("taskflow_chat_archive","Убрать чат-сессию или тему задачи в архив: из списка уходит, история остаётся, statistics целы. Только чаты, где у тебя есть право уборки; постоянные комнаты (личная, группа, общая) не убираются. Это штатный путь уборки — в базу данных не ходи.",Type.Object({chat_id:Type.String({description:"Чат или тема задачи"}),reason:optional("Коротко, почему убираем")}),async p=>{
      const data=await asRole(role,"POST",`/api/threads/${p.chat_id}/archive`) as any;
      return {archived:true,chat_id:p.chat_id,reason:p.reason??null,chat:data.chat};
    }),
    tool("taskflow_chats_cleanup_preview","Предпросмотр уборки: сколько пустых тем задач сервер считает мусором и какие именно (без сообщений, без очереди доставки, не тронуты два часа). Ничего не меняет — покажи список владельцу и дождись его «давай».",Type.Object({}),async()=>{
      return await asRole(role,"GET","/api/threads/cleanup/candidates");
    }),
    tool("taskflow_chats_cleanup","Уборка пустых тем задач: архивирует ровно то, что показал предпросмотр. Только после явного подтверждения владельца в этом ходе; без него не вызывай.",Type.Object({confirm:Type.Optional(Type.Boolean({description:"Подтверждение владельца"})),}),async p=>{
      if(p.confirm!==true) throw new ToolError("Сначала taskflow_chats_cleanup_preview, покажи список владельцу и дождись подтверждения");
      return await asRole(role,"POST","/api/threads/cleanup",{confirm:true});
    }),
    tool("taskflow_chat_close","Закрыть или вернуть сессию чата: закрытая уходит из списка в «Закрытые», история остаётся. Постоянные комнаты не закрываются. Закрывает владелец — если сервер отказал, так и скажи владельцу и предложи taskflow_chat_archive.",Type.Object({chat_id:Type.String(),closed:Type.Optional(Type.Boolean({description:"false — вернуть из закрытых"}))}),async p=>{
      const data=await asRole(role,"POST",`/api/threads/${p.chat_id}/close`,{closed:p.closed!==false}) as any;
      return {chat:data.chat};
    }),
  ];
}
