// Сессия внешнего агента по ACP (Agent Client Protocol) с той же поверхностью,
// что у сессии Claude Code (cliAgentSession.ts) и сессии Pi: subscribe /
// prompt / steer / abort / dispose / state.messages. Так чат, шаги плана,
// живой ход и сторож тишины работают с любым ACP-агентом без переделок.
//
// Протокол — официальный SDK @agentclientprotocol/sdk (v1, stdio, JSON-RPC).
// Один процесс агента и одна ACP-сессия на весь разговор: агент сам держит
// контекст, TaskFlow отдаёт ему только инструкцию (в первом ходе) и задания.
// Агенты, умеющие ACP сами: Gemini CLI (`gemini --acp`), OpenCode
// (`opencode acp`), Hermes (`hermes acp`) — проверено 26.10.2026.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type McpServer,
  type PermissionOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import {
  cliEnv,
  cliSessionScaffold,
  type CliAgentSession,
  type CliSessionInput,
} from "./cliAgentSession.js";
import { piActionLabel } from "./externalActionLabels.js";
import { THINKING_LEVELS } from "./thinkingLevels.js";

type Listener = (event: any) => void;

export interface AcpSessionInput extends CliSessionInput {
  /** Аргументы запуска агента в режиме ACP (например, ["--acp"] или ["acp"]). */
  args: string[];
  /** MCP-серверы, которые агент подключит в сессии (например, TaskFlow). */
  mcpServers?: McpServer[];
  publicPiActions?: boolean;
}

/** Разрешение без человека, как `--permission-mode bypassPermissions` у Claude Code. */
export function pickAllowOption(options: PermissionOption[]): string | null {
  const allow =
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always");
  return allow?.optionId ?? null;
}

/** Переводчик событий ACP `session/update` в события Pi. Отдельно — чтобы проверять без процесса. */
export class AcpUpdateTranslator {
  text = "";
  private thinking = false;
  private openTools = new Set<string>();
  get hasOpenTools(): boolean { return this.openTools.size > 0; }

  private readonly publicLabels = new Map<string, ReturnType<typeof piActionLabel>>();

  constructor(private readonly emit: (event: any) => void, private readonly publicPiActions=false) {}

  private endThinking(): void {
    if (!this.thinking) return;
    this.thinking = false;
    this.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_end" } });
  }

  update(u: SessionUpdate): void {
    switch (u.sessionUpdate) {
      case "agent_thought_chunk": {
        if (u.content.type !== "text") return;
        if (!this.thinking) {
          this.thinking = true;
          this.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } });
        }
        this.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: u.content.text } });
        return;
      }
      case "agent_message_chunk": {
        if (u.content.type !== "text") return;
        this.endThinking();
        this.text += u.content.text;
        this.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: u.content.text } });
        return;
      }
      case "tool_call": {
        this.endThinking();
        this.openTools.add(u.toolCallId);
        const label=this.publicPiActions?piActionLabel(u.kind,u.title,u.rawInput):undefined;
        if(label)this.publicLabels.set(u.toolCallId,label);
        this.emit({
          type: "tool_execution_start",
          toolCallId: u.toolCallId,
          toolName: this.publicPiActions ? u.kind ?? "other" : u.kind ?? u.title,
          args: u.rawInput ?? {},
          ...(label?{publicToolDescription:label.text}:{}),
        });
        if (u.status === "completed" || u.status === "failed") this.finishTool(u.toolCallId, u.status === "failed");
        return;
      }
      case "tool_call_update": {
        if(this.publicPiActions && this.openTools.has(u.toolCallId)) {
          const label=piActionLabel(u.kind,u.title,u.rawInput);
          const previous=this.publicLabels.get(u.toolCallId);
          if(previous && label.specificity>previous.specificity){
            this.publicLabels.set(u.toolCallId,label);
            this.emit({type:"public_tool_description",toolCallId:u.toolCallId,publicToolDescription:label.text});
          }
        }
        if (u.status === "completed" || u.status === "failed") this.finishTool(u.toolCallId, u.status === "failed");
        return;
      }
      default:
        return;
    }
  }

  private finishTool(id: string, isError: boolean): void {
    if (!this.openTools.delete(id)) return;
    this.publicLabels.delete(id);
    this.emit({ type: "tool_execution_end", toolCallId: id, isError });
  }

  /** Ход закончен: закрыть мысль и незакрытые инструменты. */
  finish(): void {
    this.endThinking();
    for (const id of [...this.openTools]) this.finishTool(id, true);
  }
}

export interface AcpModel {
  id: string;
  title: string;
}

/**
 * Отказ внешнего агента — человеческим языком. ACP отдаёт только «Internal
 * error» (в данных — `admitted_turn_failed`), а настоящая причина (402 у
 * провайдера, недоступная модель) остаётся в логах агента. Поэтому называем
 * модель и самую частую причину: владелец должен понять, что менять — модель
 * в пилюле, а не сервер (02.12.2026: «падаешь типо на опенкоде»).
 */
export function acpFailureMessage(failure: string, model: string | null): string {
  const where = model ? ` на модели «${model}»` : "";
  if (/admitted_turn_failed|Internal error/i.test(failure)) {
    return `внешний агент не смог начать ход${where}: провайдер отказал — нет баланса/подписки или модель недоступна (ответ агента: ${failure})`;
  }
  return `внешний агент не ответил${where}: ${failure}`;
}

/** Селект-настройка сессии ACP: модель, уровень размышлений, режим правок. */
export interface AcpSelectOption {
  id: string;
  current: string;
  choices: AcpModel[];
}

/** Настройка сессии по категории ACP; нет её — null. Варианты бывают плоским списком или группами. */
export function selectConfigOption(configOptions: unknown, category: string): AcpSelectOption | null {
  if (!Array.isArray(configOptions)) return null;
  const option = configOptions.find((o: any) => o?.category === category && o?.type === "select");
  if (!option) return null;
  const flat = (option.options ?? []).flatMap((o: any) => (Array.isArray(o?.options) ? o.options : [o]));
  return {
    id: option.id,
    current: option.currentValue,
    choices: flat.map((o: any) => ({ id: o.value, title: o.name ?? o.value })),
  };
}

/** Настройка сессии с выбором модели (ACP session config options); нет её — null. */
export function modelConfigOption(configOptions: unknown): { id: string; current: string; models: AcpModel[] } | null {
  const option = selectConfigOption(configOptions, "model");
  return option ? { id: option.id, current: option.current, models: option.choices } : null;
}

/** Настройка сессии с уровнем размышлений (ACP thought_level); нет её — null. */
export function thinkingConfigOption(configOptions: unknown): AcpSelectOption | null {
  return selectConfigOption(configOptions, "thought_level");
}

/** Уровень размышлений: в словаре TaskFlow выключенные — «off», у ACP — «none». */
export function acpEffortValue(level: string): string {
  return level === "off" ? "none" : level;
}
export function chatEffortLevel(value: string): string {
  return value === "none" ? "off" : value;
}

export interface AcpCapabilities {
  models: AcpModel[];
  /** Уровни размышлений в словаре TaskFlow (off = ACP none); пусто — агент их не меняет. */
  thinkingLevels: string[];
  currentModel: string | null;
  currentThinkingLevel: string | null;
}

/** Что умеет агент: одна пустая сессия, агент сам называет модели и уровни размышлений. */
export async function listAcpCapabilities(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}): Promise<AcpCapabilities> {
  const child = spawn(input.command, input.args, {
    cwd: input.cwd,
    env: { ...cliEnv(), ...input.env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  child.stdin.on("error", () => {});
  let timer: NodeJS.Timeout | undefined;
  const failed = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`агент завершился с кодом ${code}`)));
    timer = setTimeout(() => reject(new Error("агент не назвал модели вовремя")), input.timeoutMs ?? 20_000);
  });
  failed.catch(() => {});
  try {
    const connection = client({ name: "taskflow" }).connect(
      ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>),
    );
    await Promise.race([
      connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }),
      failed,
    ]);
    const created = await Promise.race([
      connection.agent.request(methods.agent.session.new, { cwd: input.cwd, mcpServers: [] }),
      failed,
    ]);
    const models = modelConfigOption(created.configOptions);
    const effort = thinkingConfigOption(created.configOptions);
    const levels = new Set<string>();
    for (const choice of effort?.choices ?? []) {
      const level = chatEffortLevel(choice.id);
      if ((THINKING_LEVELS as readonly string[]).includes(level)) levels.add(level);
    }
    return {
      models: models?.models ?? [],
      thinkingLevels: [...levels],
      currentModel: models?.current ?? null,
      currentThinkingLevel: effort ? chatEffortLevel(effort.current) : null,
    };
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

/** Каталог моделей агента: одна пустая сессия, агент сам называет, чем умеет работать. */
export async function listAcpModels(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}): Promise<AcpModel[]> {
  return (await listAcpCapabilities(input)).models;
}


type AcpTokenCounts = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type AcpTurnUsage = AcpTokenCounts & { costUsd: number | null; calls: number };

function acpCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * Достаёт расход одного хода из ответа session/prompt или его метаданных.
 *
 * Grok Build кладёт расход хода в result._meta.usage (inputTokens, outputTokens,
 * cachedReadTokens, cacheCreationTokens). Goose отдаёт в result.usage
 * кумулятивные итоги сессии, поэтому для него вычитаем предыдущий итог.
 * В ACP inputTokens обычно включает кэш; в TaskFlow model_usage хранит input
 * и cache_read/cache_write раздельно, поэтому вычитаем кэш из input.
 */
export function acpTurnUsage(
  response: any,
  agentName: string,
  previousCumulative?: AcpTokenCounts,
): { usage: AcpTurnUsage | null; cumulative?: AcpTokenCounts } {
  const meta = response && typeof response._meta === "object" && response._meta ? response._meta : {};
  const metaUsage = meta.usage && typeof meta.usage === "object" ? meta.usage : null;
  const raw = (metaUsage ?? (response && response.usage && typeof response.usage === "object" ? response.usage : null)) as Record<string, unknown> | null;
  if (!raw) return { usage: null };
  const grossInput = acpCount(raw.inputTokens ?? raw.input_tokens);
  const output = acpCount(raw.outputTokens ?? raw.output_tokens);
  const cacheRead = acpCount(raw.cachedReadTokens ?? raw.cacheReadTokens ?? raw.cache_read_input_tokens);
  const cacheWrite = acpCount(raw.cachedWriteTokens ?? raw.cacheCreationTokens ?? raw.cacheWriteTokens ?? raw.cache_creation_input_tokens);
  const input = Math.max(0, grossInput - cacheRead - cacheWrite);
  const counts = { input, output, cacheRead, cacheWrite };
  const cumulative = !metaUsage && /goose/i.test(agentName);
  if (cumulative) {
    const prev = previousCumulative ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const delta = {
      input: Math.max(0, counts.input - prev.input),
      output: Math.max(0, counts.output - prev.output),
      cacheRead: Math.max(0, counts.cacheRead - prev.cacheRead),
      cacheWrite: Math.max(0, counts.cacheWrite - prev.cacheWrite),
    };
    if (delta.input + delta.output + delta.cacheRead + delta.cacheWrite <= 0) return { usage: null, cumulative: counts };
    const cost = typeof raw.costUsd === "number" && Number.isFinite(raw.costUsd) ? raw.costUsd : null;
    return { usage: { ...delta, costUsd: cost, calls: acpCount(raw.modelCalls) || 1 }, cumulative: counts };
  }
  if (counts.input + output + cacheRead + cacheWrite <= 0) return { usage: null };
  const cost = typeof raw.costUsd === "number" && Number.isFinite(raw.costUsd) ? raw.costUsd : null;
  return { usage: { ...counts, costUsd: cost, calls: acpCount(raw.modelCalls) || 1 } };
}

export async function createAcpAgentSession(input: AcpSessionInput): Promise<CliAgentSession> {
  const listeners = new Set<Listener>();
  const messages: any[] = [];
  const steerQueue: string[] = [];
  let sessionId: string | null = null;
  let proc: ChildProcessWithoutNullStreams | null = null;
  let conn: ClientConnection | null = null;
  let translator: AcpUpdateTranslator | null = null;
  let activeModel: string | null = null;
  let running = false;
  let aborted = false;
  let disposed = false;
  let instructed = false;
  let errTail = "";
  let agentName = "";
  let cumulativeUsage: AcpTokenCounts | undefined;
  let settledSuccessfully = false;

  const emit = (event: any) => {
    for (const l of listeners) {
      try {
        l(event);
      } catch {
        /* слушатель не роняет ход */
      }
    }
  };

  async function connect(): Promise<void> {
    if (conn && sessionId) return;
    const child = spawn(input.command ?? "", input.args, {
      cwd: input.cwd,
      env: { ...cliEnv(), ...input.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    proc = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      errTail = (errTail + chunk).slice(-2000);
    });
    child.stdin.on("error", () => {});
    const spawnFailed = new Promise<never>((_, reject) => {
      child.once("error", (error) => reject(error));
      child.once("close", (code) => reject(new Error(`агент завершился с кодом ${code}: ${errTail.trim().slice(-500)}`)));
    });
    spawnFailed.catch(() => {});
    const app = client({ name: "taskflow" })
      .onNotification(methods.client.session.update, async ({ params }) => {
        if (params.sessionId === sessionId) translator?.update(params.update);
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        if (aborted || !running || params.sessionId !== sessionId) return { outcome: { outcome: "cancelled" } };
        const optionId = pickAllowOption(params.options);
        return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
      });
    conn = app.connect(ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
    const initialized = (await Promise.race([
      conn.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }),
      spawnFailed,
    ])) as { agentInfo?: { name?: string } } | undefined;
    agentName = String(initialized?.agentInfo?.name ?? "");
    // Сессия агента: сначала пробуем ПРОДОЛЖИТЬ сохранённую (chat_sessions →
    // resumeSessionId), и только если её нет — новую. Раньше здесь всегда
    // вызывался session/new: на каждое сообщение в приложении агента появлялась
    // новая сессия (52 за три дня в ~/.hermes/state.db) и агент не помнил
    // предыдущий ход (владелец 02.12.2026).
    const wantsConfig = Boolean(input.model || input.thinkingLevel);
    const resume = (input.resumeSessionId ?? "").trim();
    let created: { sessionId: string; configOptions?: unknown } | null = null;
    if (resume) {
      try {
        const loaded = (await Promise.race([
          conn.agent.request(methods.agent.session.load, {
            sessionId: resume,
            cwd: input.cwd,
            mcpServers: input.mcpServers ?? [],
          }),
          spawnFailed,
        ])) as { configOptions?: unknown } | null | undefined;
        // Агент отвечает null/void, если сессии уже нет (Hermes: LoadSessionResponse | None).
        // Пустой ответ тоже считаем отсутствием сессии: продолжать нечего.
        const loadedOk =
          loaded !== null && loaded !== undefined &&
          typeof loaded === "object" && Object.keys(loaded as object).length > 0;
        if (loadedOk) {
          // Модель/уровень меняются настройкой сессии: нет configOptions и просят
          // настройку — продолжаем нельзя, иначе выбор молча не применится.
          if ((loaded as { configOptions?: unknown }).configOptions || !wantsConfig) {
            created = { sessionId: resume, configOptions: (loaded as { configOptions?: unknown }).configOptions };
            // Инструкция TaskFlow уже в истории продолженной сессии — второй раз не шлём.
            instructed = true;
          }
        }
      } catch {
        /* сессии нет или агент не умеет load — ниже обычная новая */
      }
    }
    if (!created) {
      created = (await Promise.race([
        conn.agent.request(methods.agent.session.new, { cwd: input.cwd, mcpServers: input.mcpServers ?? [] }),
        spawnFailed,
      ])) as { sessionId: string; configOptions?: unknown };
    }
    // Выбранная модель ставится настройкой сессии. Чужую не подменяем молча:
    // иначе владелец думал бы, что работает одна модель, а работала другая.
    const option = modelConfigOption(created.configOptions);
    if (input.model && input.model !== option?.current) {
      if (!option?.models.some((m) => m.id === input.model)) {
        conn = null;
        child.kill();
        throw new Error(`у агента нет модели «${input.model}»`);
      }
      await Promise.race([
        conn.agent.request(methods.agent.session.setConfigOption, {
          sessionId: created.sessionId,
          configId: option.id,
          value: input.model,
        }),
        spawnFailed,
      ]);
    }
    // Уровень размышлений — такая же настройка сессии (ACP thought_level).
    // Молча не подменяем: агент такого уровня не знает — ход об этом скажет.
    if (input.thinkingLevel) {
      const effort = thinkingConfigOption(created.configOptions);
      const wanted = acpEffortValue(input.thinkingLevel);
      if (!effort) {
        conn = null;
        child.kill();
        throw new Error(`агент не умеет менять уровень размышлений`);
      }
      if (wanted !== effort.current) {
        if (!effort.choices.some((choice) => choice.id === wanted)) {
          conn = null;
          child.kill();
          throw new Error(`у агента нет уровня размышлений «${input.thinkingLevel}»`);
        }
        await Promise.race([
          conn.agent.request(methods.agent.session.setConfigOption, {
            sessionId: created.sessionId,
            configId: effort.id,
            value: wanted,
          }),
          spawnFailed,
        ]);
      }
    }
    const active = input.model ?? option?.current;
    if (active) input.onModel?.(active);
    // Чем именно работает агент — в тексте ошибки хода: иначе «Internal error»
    // не говорит, какую модель винить (владелец 02.12.2026: «падаешь типо на опенкоде»).
    activeModel = active ?? null;
    sessionId = created.sessionId;
  }

  async function runTurn(text: string): Promise<void> {
    if (disposed) throw new Error("сессия внешнего агента закрыта");
    if (running) throw new Error("внешний агент уже выполняет ход");
    running = true;
    aborted = false;
    settledSuccessfully = false;
    messages.push({ role: "user", content: [{ type: "text", text }] });
    emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text }] } });
    const turn = new AcpUpdateTranslator(emit,input.publicPiActions);
    translator = turn;
    let stopReason: string | null = null;
    let failure: string | undefined;
    let response: any = null;
    try {
      await connect();
      // У ACP нет отдельного системного промпта: инструкция TaskFlow идёт
      // в начале первого сообщения разговора.
      const body = instructed ? text : `${input.systemPrompt}\n\n---\n\n${text}`;
      instructed = true;
      response = await conn!.agent.request(methods.agent.session.prompt, {
        sessionId: sessionId!,
        prompt: [{ type: "text", text: body }],
      });
      stopReason = response.stopReason;
    } catch (error) {
      const details = (error as any)?.data?.details;
      failure = error instanceof Error ? error.message : String(error);
      // ACP кладёт причину в data.details — без неё «Internal error» пустой.
      if (details && !failure.includes(String(details))) failure = `${failure} [${details}]`;
    } finally {
      settledSuccessfully = !failure && stopReason === "end_turn" && !aborted && !turn.hasOpenTools;
      turn.finish();
      translator = null;
      running = false;
    }
    const ok = !failure && stopReason === "end_turn";
    const wasAborted = aborted || stopReason === "cancelled";
    const errorMessage = wasAborted
      ? "ход прерван"
      : failure ?? (stopReason && stopReason !== "end_turn" ? `агент остановился: ${stopReason}` : undefined);
    if (turn.text) emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: turn.text }] } });
    // Расход хода, если агент его прислал (Grok Build — _meta.usage, Goose — usage).
    // Если ACP-агент молчит о токенах, нули не выдумываем: события просто нет.
    const parsedUsage = acpTurnUsage(response, agentName, cumulativeUsage);
    if (parsedUsage.cumulative) cumulativeUsage = parsedUsage.cumulative;
    if (parsedUsage.usage) {
      const u = parsedUsage.usage;
      emit({
        type: "turn_usage",
        usage: {
          input: u.input,
          output: u.output,
          cacheRead: u.cacheRead,
          cacheWrite: u.cacheWrite,
          costUsd: u.costUsd,
          generationMs: null,
          model: activeModel,
          contextTokens: u.input + u.cacheRead + u.cacheWrite,
          calls: u.calls,
        },
      });
    }
    // Тот же формат, что у Pi: lastAssistantLimitError смотрит stopReason/errorMessage.
    messages.push({
      role: "assistant",
      content: turn.text ? [{ type: "text", text: turn.text }] : [],
      stopReason: wasAborted ? "aborted" : ok ? "stop" : "error",
      ...(errorMessage ? { errorMessage } : {}),
    });
    if (failure && !wasAborted) throw new Error(acpFailureMessage(failure, activeModel).slice(0, 600));
  }

  const session = cliSessionScaffold({
    systemPrompt: input.systemPrompt,
    messages,
    listeners,
    sessionId: () => sessionId,
    runTurn,
    onTurnEnd: input.onTurnEnd,
    maxFollowUps: input.maxFollowUps,
    isAborted: () => aborted,
    // Уточнение, пришедшее во время хода, — следующим ходом той же сессии:
    // в ACP нет ввода посреди хода.
    takeSteer: () => (steerQueue.length && !disposed ? steerQueue.splice(0).join("\n\n") : null),
    async steer(text) {
      if (disposed) throw new Error("внешний агент не принимает ввод");
      steerQueue.push(text);
    },
    async abort() {
      aborted = true;
      if (conn && sessionId && running) {
        await conn.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      conn?.close();
      proc?.kill("SIGTERM");
      listeners.clear();
    },
  });
  session.isReusable = () => settledSuccessfully && !disposed && !running && !aborted
    && steerQueue.length === 0 && Boolean(sessionId && conn && proc && proc.exitCode === null
      && proc.signalCode === null && !proc.killed && !proc.stdin.destroyed && !proc.stdout.destroyed);
  session.reloadAcpRun = async servers => {
    if (!session.isReusable?.() || !conn || !sessionId) throw new Error("ACP session is not idle");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // OpenCode 2.4.5: native session/load keeps global MCP connections,
      // closes the old injected bridges and opens this turn's new bridges.
      const loaded = await Promise.race([
        conn.agent.request(methods.agent.session.load, {sessionId, cwd:input.cwd, mcpServers:servers}),
        new Promise<never>((_, reject)=>{timer=setTimeout(()=>reject(new Error("ACP reload timeout")),10_000);}),
      ]) as {configOptions?:unknown} | null;
      if (!loaded || typeof loaded !== "object" || Object.keys(loaded).length === 0)
        throw new Error("ACP could not reload the native session");
      const model = modelConfigOption(loaded.configOptions);
      const effort = thinkingConfigOption(loaded.configOptions);
      // A changed/missing model config is not silently accepted. Cold path
      // already knows how to restore the requested settings safely.
      if ((input.model && model?.current !== input.model) ||
          (input.thinkingLevel && effort?.current !== acpEffortValue(input.thinkingLevel)))
        throw new Error("ACP model or thinking setting changed during reload");
      const current = input.model ?? model?.current;
      if (current) { activeModel = current; input.onModel?.(current); }
    } catch (error) {
      settledSuccessfully = false;
      throw error;
    } finally { clearTimeout(timer); }
  };
  return session;
}
