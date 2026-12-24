import { ChatWorkflow, parallelSchema } from "./chatWorkflow.js";
import { safeReviewDiagnostic } from "./chatReviewDiagnostics.js";
import { Type } from "typebox";
import { isReadToolName } from "./chatWorkMode.js";
import type { Tool } from "./universalTaskflow.js";
import { shellReceipt, type ChatToolReceipt } from "./chatToolReceipts.js";
import { appendReviewEvidence, reviewEvidenceKey } from "../lib/reviewEvidence.js";

type Turn = {
  mode?: string;
  roleCallChild?: boolean;
  compactOnly?: boolean;
  goalId?: string;
  goalFormatRetryOnly?: boolean;
};
export function appliesToWorkCycle(input: Turn, execution: string) {
  return (
    execution === "chat" &&
    (input.mode ?? "work") === "work" &&
    !input.roleCallChild &&
    !input.compactOnly &&
    !input.goalId &&
    !input.goalFormatRetryOnly
  );
}

type State = {
  item: string;
  revision: number;
  waiting: boolean;
  blocked: boolean;
  operations?: string[];
  check?: { verdict: string; reason: string };
  phase?: string;
  stopped?: boolean;
  finished?: boolean;
  blockReason?: string | null;
  targets?: string[];
  pending?: boolean;
  delegate?: boolean;
};
const PLAN = "taskflow_work_plan",
  SUBMIT = "taskflow_work_item_submit",
  ASK = "taskflow_ask_user_question";
// Проверка файла или документа относится к конкретному результату, в том
// числе для удалённого проекта. Для остальных работ проверяем чтение данных.
function artifact(name: string, args: any, result: any): string | undefined {
  if (name === "taskflow_chat_read" && args.chat_id && !args.query) return "chat:" + args.chat_id;
  if (name === "taskflow_doc_write" || name === "taskflow_doc_read") {
    let id = args.id;
    if (!id && name === "taskflow_doc_write") {
      try {
        id = JSON.parse(result?.content?.[0]?.text)?.id;
      } catch {
        return;
      }
    }
    if (id) return "note:" + id;
  }
  if (["write", "edit", "read"].includes(name) && args.path) return "file:" + args.path;
  if (
    ["taskflow_host_write", "taskflow_host_edit", "taskflow_host_read"].includes(name) &&
    args.arguments?.path
  )
    return "host:" + JSON.stringify([args.machine, args.project_id, args.task_id, args.arguments.path]);
}
const evidence = new Set([
  "read",
  "grep",
  "taskflow_host_read",
  "taskflow_host_grep",
  "taskflow_chat_read",
  "taskflow_doc_read",
  "taskflow_task",
  "taskflow_kb_search",
  "web_get",
  "web_search",
  "ocr",
  "youtube",
]);
const key = (s: State) => reviewEvidenceKey({surface:"chat",subject:s.item,revision:s.revision});

function operationLine(name: string, args: any, value: any): string {
  let argsText = "";
  try { argsText = JSON.stringify(args ?? {}, (key, item) => key === "intent" ? undefined : item); } catch { argsText = ""; }
  const cleanArgs = safeReviewDiagnostic(argsText, false)?.slice(0, 220) ?? "";
  const content = value?.content
    ?.filter((part: any) => part?.type === "text" || typeof part?.text === "string")
    .map((part: any) => String(part.text ?? ""))
    .join("\n") ?? "";
  const output = content || (typeof value?.structuredContent?.output === "string" ? value.structuredContent.output : "");
  const cleanOutput = output ? safeReviewDiagnostic(output, true)?.slice(0, 500) ?? "" : "";
  const failed = value?.isError ? " (ошибка)" : "";
  return `${name}${failed} ${cleanArgs}${cleanOutput ? " → " + cleanOutput : ""}`.trim().slice(0, 750);
}

// План и открытый вопрос живут в БД. Подтверждение проверки действует только
// внутри одного запуска и одной ревизии. После восстановления проверяем заново.
export class ChatWorkCycle {
  private working = false;
  private evidence: string[] = [];
  private evidenceScope = "";
  private dispatchCall?: (args: any) => Promise<any>;
  private targets = new Set<string>();
  private checked = new Set<string>();
  private exclusive = false;
  private active = 0;
  private version = 0;
  private observed = "";
  private unclassifiedShellScope = "";
  private receiptScope = "";
  private toolReceipts: ChatToolReceipt[] = [];
  private freshReceiptAt = "";
  private mutationNeedsRead = "";
  private writers = 0;
  private canDelegate = false;
  private operationLog: string[] = [];
  private operationScope = "";
  constructor(
    private state: () => State,
    private store?: {
      target?(item: string, path: string): void;
      schedule(items: string[]): void;
      started(item: string, room: string): void;
      operation?(item: string, line: string): void;
      clearOperations?(item: string): void;
    },
    private route?: import("../lib/jevAssist.js").ChatRoute,
    private workflow?: ChatWorkflow,
  ) {
    this.working = !!this.state().item;
    this.syncOperations(this.state().item ?? "");
    if (this.working) this.workflow?.activate();
  }

  private syncOperations(item: string) {
    if (this.operationScope === item) return;
    this.operationScope = item;
    this.operationLog = item ? [...(this.state().operations ?? [])] : [];
  }

  private recordOperation(name: string, args: any, value: any) {
    const item = this.state().item;
    if (!item) return;
    // Shell already передаётся проверяющему отдельными обезличенными
    // квитанциями toolReceipts; полный вывод и подписи сюда не копируем.
    if (name === "bash" || name === "taskflow_host_bash") return;
    this.syncOperations(item);
    const line = operationLine(name, args, value);
    if (!line || this.operationLog[this.operationLog.length - 1] === line) return;
    this.operationLog = [...this.operationLog, line].slice(-24);
    this.store?.operation?.(item, line);
  }

  async dispatch() {
    if (this.dispatchCall) await this.workflow?.dispatch(this.dispatchCall);
  }
  finalNotice() {
    const s = this.state();
    if (s.waiting) return "Ожидаю ответа на уточнение.";
    if (s.pending) return "Ожидаю результаты вызванных ролей.";
    if (s.stopped) return "Работа остановлена.";
    if (s.finished) return null;
    if (s.blocked || (s.phase === "blocked" && s.check))
      return "Работа заблокирована. " + (s.check?.reason ?? s.blockReason ?? "Проверь причину в плане.");
    return null;
  }

  paused() {
    const s = this.state();
    return !!(s.waiting || s.pending || s.blocked || (s.phase === "blocked" && s.check));
  }

  wrap(tool: Tool): Tool {
    let { parameters, description } = tool;
    if (tool.name === SUBMIT) {
      const verification = Type.Optional(
        Type.String({
          description: "Для done укажи, что проверено отдельным чтением после работы и что подтвердилось.",
        }),
      );
      parameters = { ...parameters, properties: { ...parameters.properties, verification } };
      description +=
        " Для done после последнего изменения или вызова коллеги отдельно прочитай результат и передай verification.";
    }
    if (tool.name === "taskflow_call_role" && this.workflow) {
      parameters = {
        ...parameters,
        properties: {
          ...parameters.properties,
          replaces: Type.Optional(
            Type.String({
              description: "При повторе после отказа с другим исполнителем укажи здесь ключ прежней роли.",
            }),
          ),
        },
      };
    }
    if (tool.name === PLAN && this.canDelegate) {
      const delegate_items = Type.Optional(
        Type.Array(Type.String(), {
          description:
            "При создании составного плана укажи id пунктов с независимой работой для taskflow_call_role или [] для самостоятельной работы.",
        }),
      );
      parameters = {
        ...parameters,
        properties: {
          ...parameters.properties,
          delegate_items,
          ...(this.workflow ? { parallel: parallelSchema } : {}),
        },
      };
    }
    return {
      ...tool,
      parameters,
      description,
      execute: (id, args, ...rest) =>
        this.run(tool.name, args, () => tool.execute(id, args, ...rest), rest[0]),
    };
  }

  operations(tools: Tool[]) {
    const call = tools.find((t) => t.name === "taskflow_call_role");
    if (call) this.dispatchCall = (args) => call.execute(crypto.randomUUID(), args);
    this.canDelegate = tools.some((t) => t.name === "taskflow_call_role");
    // The integration dispatcher guards the actual selected command, not the envelope.
    return tools.map(t=>t.name==="taskflow_integration_call"?t:this.wrap(t));
  }

  async run<T>(name: string, args: any, execute: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (name === "taskflow_thread_send" || (name === PLAN && !args.items)) return execute();
    const s = this.state();
    const read = isReadToolName(name);
    const control = name === PLAN || name === SUBMIT || name === ASK;
    if (this.exclusive || (control && this.active)) throw new Error("Дождись завершения текущих действий.");
    if (s.waiting && !read) throw new Error("Дождись ответа владельца на открытый вопрос.");
    if ((s.finished || s.stopped) && !read && name !== ASK)
      throw Error("Поручение уже закрыто. Не повторяй исполнение.");
    if (name === "taskflow_call_role" && args.replaces)
      this.workflow?.validateReplacement(String(args.role).trim(),args.replaces);
    if (name === PLAN && s.item) this.workflow?.validateUpdate(args.items);
    if (name === PLAN && args.parallel?.length) {
      if (!this.dispatchCall || !this.workflow || s.item)
        throw Error("Автозапуск доступен только при создании плана с правом вызова коллег.");
      this.workflow.validate(args.items, args.parallel);
    }
    if (name === PLAN && !s.item && this.route === "PLAN" && args.items.length < 2) {
      throw new Error("Составное поручение требует как минимум два этапа. Укажи отдельные результаты.");
    }

    if (
      name === PLAN &&
      this.canDelegate &&
      args.items.length > 1 &&
      !s.item &&
      !args.parallel?.length &&
      !Array.isArray(args.delegate_items)
    )
      throw new Error(
        "Оцени независимые части плана: передай delegate_items с id пунктов для коллег или [] при отсутствии таких частей.",
      );
    if (name === PLAN && args.delegate_items?.some((id: string) => !args.items.some((i: any) => i.id === id)))
      throw new Error("В delegate_items допустимы только id из items.");
    this.syncOperations(s.item);
    if (name === SUBMIT && args.outcome !== "blocked") {
      if (s.pending) throw new Error("Дождись завершения вызванных ролей.");
      if (s.delegate)
        throw new Error("Сначала вызови taskflow_call_role для запланированной независимой части.");
      const missing = [...new Set([...(s.targets ?? []), ...this.targets])].filter(
        (t) => !this.checked.has(t),
      );
      if (missing.length)
        throw new Error(
          "Для проверки прочитай результаты (chat — taskflow_chat_read с chat_id): " + missing.join(", "),
        );
      const factualReceiptForReview = this.workflow && this.freshReceiptAt === key(s) &&
        this.mutationNeedsRead !== key(s) && !(s.targets?.length || this.targets.size);
      if (this.workflow) {
        if (!s.item || (this.observed !== key(s) && !factualReceiptForReview && !this.operationLog.length)) {
          const detail = s.item && this.unclassifiedShellScope === key(s)
            ? " Сервер не распознал команду Bash как безопасное чтение. Открой файл через read, найди строки через grep или приложи фактическую проверку результата штатным инструментом."
            : "";
          throw new Error("Нужна фактическая проверка: выполни операции по пункту и передай их результат." + detail);
        }
      } else if (!s.item || (this.observed !== key(s) && !factualReceiptForReview)) {
        const detail = s.item && this.unclassifiedShellScope === key(s)
          ? " Сервер не распознал команду Bash как безопасное чтение. Открой файл через read, найди строки через grep или приложи фактическую проверку результата штатным инструментом."
          : "";
        throw new Error("Нужна отдельная успешная проверка: прочитай итог после последнего действия." + detail);
      }
      if (!args.verification?.trim()) throw new Error("Передай результат проверки в verification.");
    }

    if (control) this.exclusive = true;
    this.active++;
    const version = this.version;
    const proofScope = key(s);
    const shell = name === "bash" || name === "taskflow_host_bash";
    if (!read) {
      this.freshReceiptAt = "";
      if (!control && !shell) this.mutationNeedsRead = proofScope;
      this.unclassifiedShellScope = (name === "bash" || name === "taskflow_host_bash") ? proofScope : "";
      this.writers++;
      this.version++;
      this.observed = "";
      this.checked.clear();
    }
    try {
      if (!read) this.evidence = [];
      if (!read && name !== SUBMIT) this.workflow?.invalidate();
      if (name === SUBMIT && args.outcome !== "blocked" && this.workflow && !args.role && args.item_id !== s.item)
        throw Error("Сдай текущий пункт");
      const result = await execute();
      if (s.item && !control) this.recordOperation(name, args, result);
      const receipt = shell && s.item && !signal?.aborted && key(this.state())===proofScope
        ? shellReceipt(name,args,result) : undefined;
      if (receipt) {
        if (this.receiptScope!==proofScope) {
          this.receiptScope=proofScope;
          this.toolReceipts=[];
        }
        this.toolReceipts=[...this.toolReceipts,receipt].slice(-6);
        if (receipt.changedFiles) this.mutationNeedsRead=proofScope;
        // Admits independent review of an observation, not proof of no writes.
        // Overlapping writes and tracked changes still require a fresh read.
        if (receipt.exitCode===0 && receipt.output && !receipt.outputHidden &&
            this.writers===1 && version+1===this.version) this.freshReceiptAt=proofScope;
      }
      if ((result as any)?.isError) {
        this.freshReceiptAt="";
        this.evidence = [];
        this.observed = "";
        this.checked.clear();
        this.version++;
        return result;
      }
      const target = artifact(name, args, result);
      if (!read && target) {
        this.targets.add(target);
        this.store?.target?.(s.item, target);
      }
      if (name === "bash" || name === "taskflow_host_bash") {
        const files = (result as any)?.details?.taskflow_file_changes?.files ?? [];
        for (const file of files) {
          if (!file.path || file.after == null) continue;
          const changed =
            name === "bash"
              ? "file:" + file.path
              : artifact("taskflow_host_read", { ...args, arguments: { path: file.path } }, result)!;
          this.targets.add(changed);
          this.store?.target?.(s.item, changed);
        }
      }
      if (name === SUBMIT || name === PLAN) this.targets.clear();
      if (name === PLAN) {
        this.working = true;
        this.workflow?.activate();
        this.route = undefined;
        if (args.delegate_items) this.store?.schedule(args.delegate_items);
        if (args.parallel?.length && this.dispatchCall)
          await this.workflow?.schedule(args.parallel, this.dispatchCall);
      }
      if (name === SUBMIT && args.outcome !== "blocked") {
        this.store?.clearOperations?.(s.item);
        this.operationLog = [];
        await this.dispatch();
      }
      if (name === "taskflow_call_role") {
        const room = (result as any)?.details?.room_chat_id;
        if (room) {
          this.workflow?.replacement(String(args.role).trim(), room, args.replaces);
          this.store?.started(s.item, room);
        }
      }
      let namedSkillBody = false;
      if (name === "taskflow_skills" && typeof args.name === "string") {
        try {
          namedSkillBody = (result as any)?.content?.some((part: any) => {
            if (typeof part.text !== "string") return false;
            const body = JSON.parse(part.text);
            return body.skill?.name === args.name && typeof body.instructions === "string" && body.instructions.trim().length > 0;
          }) === true;
        } catch { /* Invalid output is not evidence. */ }
      }
      const sourceMatch = name === "taskflow_code_search" && (result as any)?.details?.sourceMatches === true;
      // Статус Git дополняет уже проверенный результат, но сам не проверяет его.
      const gitContext = name === "taskflow_git_status" && (result as any)?.details?.gitStatus === true &&
        this.observed === key(s) && this.evidence.length < 12;
      // Чтение, пересекающееся с записью или работой субагента, не доказывает итог.
      if (
        read &&
        s.item &&
        !s.pending &&
        version === this.version &&
        !this.writers &&
        (namedSkillBody || sourceMatch || gitContext || evidence.has(name) || /^(things_|todoist_)/.test(name))
      ) {
        if (this.evidenceScope !== key(s)) {
          this.evidence = [];
          this.checked.clear();
          this.evidenceScope = key(s);
        }
        if (target) this.checked.add(target);
        // read(paths) is the same independent verification as read(path).
        // Register each requested file only after the successful read and the
        // same revision/concurrency checks used for a single-file receipt.
        if (name === "read" && Array.isArray(args.paths)) {
          for (const path of args.paths) {
            if (typeof path === "string" && path.trim()) this.checked.add("file:" + path);
          }
        }
        const text =
          (result as any)?.content
            ?.filter((v: any) => v.type === "text" || v.text)
            .map((v: any) => v.text)
            .join("\n") ?? "";
        const fragment = (target ?? name) + " " + text.slice(0, 1800);
        this.evidence = appendReviewEvidence({key:this.evidenceScope,items:this.evidence},key(s),[fragment]).items.slice(-12);
        if (!gitContext) this.observed = key(s);
      }
      return result;
    } catch (error) {
      this.freshReceiptAt = "";
      this.evidence = [];
      this.observed = "";
      this.checked.clear();
      this.version++;
      throw error;
    } finally {
      if (!read) {
        this.version++;
        this.writers--;
      }
      this.active--;
      if (control) this.exclusive = false;
    }
  }
}
