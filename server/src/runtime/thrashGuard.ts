// Сторож топтания (владелец 23.10.2026): роль, которая крутит одни и те же
// чтения и пересказывает одну находку, должна получить указание в свой же ход —
// «сформулируй вывод и переходи к правке».
//
// Владелец 23.10.2026, кадр из чата «Разработчик»: 22 вызова host_bash и одна и
// та же фраза «эталон найден» после каждой пачки шагов, правка так и не начата.
// Сторож тишины такое не ловит: события идут, значит роль «жива».
//
// Здесь только решение и текст. Кто и как отдаёт указание в ход — в рантаймах
// (chatSystemPrompt/PiRuntimeAdapter и inProcessRun).

export type ThrashEvent = {
  /** Имя инструмента (или операции), как она видна в событиях рантайма. */
  tool: string;
  /** Аргументы инструмента: нужны, чтобы отличить чтение в shell от записи. */
  args?: unknown;
  /** Устойчивый дайджест аргументов: одинаковый вызов — одинаковый ключ. */
  argsDigest: string;
};

export type ThrashGuardOptions = {
  /** Сколько раз один и тот же вызов считается повтором. */
  repeatLimit?: number;
  /** Сколько шагов подряд «только чтение» без единого изменения терпим. */
  readStreakLimit?: number;
  /** Сколько bash-чтений подряд «одно место за вызов» терпим. */
  oneByOneLimit?: number;
  /** Сколько bash-вызовов подряд «одна команда в каждом» терпим. */
  singleStepLimit?: number;
  /** Сколько шагов после срабатывания сторож молчит. */
  cooldownSteps?: number;
};

const DEFAULTS: Required<ThrashGuardOptions> = {
  repeatLimit: 3,
  readStreakLimit: 6,
  oneByOneLimit: 1,
  singleStepLimit: 1,
  cooldownSteps: 6,
};

/** Инструменты «только чтение»: ими роль исследует, но ничего не меняет.
 *  Список точный: широкое совпадение по подстроке ловило «taskflow_host_bash»
 *  из-за «task» и считало запись чтением. */
const RESEARCH_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "taskflow_recall",
  "taskflow_kb_search",
  "taskflow_doc_read",
  "taskflow_task",
  "taskflow_my_tasks",
  "taskflow_project_tasks",
  "taskflow_status",
  "taskflow_rules",
  "taskflow_chat_read",
  "taskflow_hosts",
  "taskflow_host_read",
  "taskflow_host_ls",
]);

const SHELL_TOOLS = new Set(["bash", "sh", "shell", "zsh", "console", "taskflow_bash", "taskflow_host_bash"]);
const READ_ONLY_COMMANDS = new Set([
  "cat", "cd", "cut", "date", "df", "diff", "du", "echo", "env", "false", "find", "getconf", "grep",
  "head", "id", "jobs", "ls", "more", "pwd", "readlink", "rg", "sed", "sort", "ss", "stat", "tail", "test",
  "tree", "true", "uniq", "wc", "which", "whoami",
]);

/**
 * Консервативная проверка shell-команды: каждый сегмент конвейера должен быть
 * заведомо read-only. Всё неизвестное (редиректы, подстановки, скрипты, флаги
 * записи) считаем изменением, чтобы сторож не пропускал опасную серию.
 */
/** Снимает обёртку удалённого запуска: `ssh -o X=y mac "zsh -lc '…'"` → внутренняя
 *  команда. Без этого серия чтений на другой машине считалась изменением и
 *  сторож молчал (разбор 01.12.2026: 30 из 101 bash ушли в ssh с чтением). */
function remoteCommand(part: string): string | null {
  let rest = part.trim();
  let found = false;
  for (let depth = 0; depth < 4; depth += 1) {
    const unquoted = rest.replace(/^(["'])([\s\S]*)\1$/, "$2").trim();
    if (unquoted !== rest) { rest = unquoted; continue; }
    const shell = rest.match(/^(?:zsh|bash|sh)\s+(?:-[A-Za-z]+\s+)*(?:-lc|-c|--login\s+-c)\s+([\s\S]+)$/);
    if (shell) { rest = shell[1].trim(); continue; }
    const ssh = rest.match(/^(?:sudo\s+)?ssh\s+([\s\S]+)$/);
    if (!ssh) break;
    found = true;
    let tail = ssh[1];
    let host = "";
    for (;;) {
      const flag = tail.match(/^(-[A-Za-z]+)(?:\s+|$)/);
      if (!flag) { const h = tail.match(/^(\S+)\s+([\s\S]+)$/); if (!h) return null; host = h[1]; tail = h[2]; break; }
      tail = tail.slice(flag[0].length);
      if (/^-[oplFiJ]$/.test(flag[1])) tail = tail.replace(/^\S+\s*/, "");
    }
    if (!host) return null;
    rest = tail.trim();
  }
  return found ? rest : null;
}

/** Флаги, которые делают команду записывающей. Проверяются внутри сегмента,
 *  а не по всей строке: у `ssh` свой `-o`, и он не про запись. */
const WRITE_FLAGS = /(?:^|\s)(?:-i(?:\s|$)|--in-place|--output(?:=|\s)|-o(?:\s|$)|-delete|-exec(?:dir)?|-ok(?:dir)?\b)/i;

/** Чтение — каждый сегмент конвейера заведомо читающий. Запись, подстановки и
 *  перенаправления в файл считаются изменением: сторож не должен пропускать
 *  опасную серию. `2>/dev/null` и `2>&1` — не запись в файл. */
function isReadOnlyShellCommand(command: string, depth = 0): boolean {
  const text = command.trim().replace(/\d?>(?:&\d|\/dev\/null)/g, " ").trim();
  if (!text || /[\n\r`$<>]/.test(text)) return false;
  return text.split(/\s*(?:&&|\|\||[;|])\s*/).every((segment) => {
    const part = segment.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, "");
    const match = part.match(/^(?:(?:sudo|command|builtin)\s+)*([A-Za-z0-9_.+-]+)(?:\s|$)/);
    // ssh проверяем раньше флагов: у него свой -o BatchMode, он не про запись.
    if (match?.[1] === "ssh" && depth < 3) {
      const inner = remoteCommand(part);
      return inner !== null && isReadOnlyShellCommand(inner, depth + 1);
    }
    if (WRITE_FLAGS.test(part)) return false;
    if (!match) return false;
    const name = match[1];
    if (READ_ONLY_COMMANDS.has(name)) return true;
    // У git читающие подкоманды явно перечислены: commit/add/checkout сюда не попадут.
    if (name === "git") {
      return /^git\s+(?:-C\s+\S+\s+)?(?:status|diff|log|show|grep|ls-files|rev-parse)(?:\s|$)/i.test(part);
    }
    return false;
  });
}

export function isResearchTool(tool: string, args?: unknown): boolean {
  const name = tool.toLowerCase();
  if (RESEARCH_TOOLS.has(name)) return true;
  if (SHELL_TOOLS.has(name)) {
    if (!args || typeof args !== "object") return false;
    const input = args as { command?: unknown; action?: unknown };
    if (input.action !== undefined) {
      // status/output/list — чтение; stop и запуск фонового процесса — изменение.
      return typeof input.action === "string" && ["status", "output", "list"].includes(input.action);
    }
    return typeof input.command === "string" && isReadOnlyShellCommand(input.command);
  }
  // MCP-инструменты: чтение — по суффиксу, запись сюда не попадает.
  return /_(read|ls|get|search|list)$/.test(name);
}

/** Чтение «по одному месту за вызов»: одна читалка в bash без склейки
 *  (`;`, `&&`, `|`) и без батча. Разбор 01.12.2026: 63 таких вызова подряд
 *  ушли на чтение файлов до первой правки, хотя всё это читается одним вызовом. */
export function isOneByOneRead(tool: string, args: unknown): boolean {
  const name = String(tool ?? "").toLowerCase();
  if (!SHELL_TOOLS.has(name)) return false;
  if (!args || typeof args !== "object") return false;
  const command = (args as { command?: unknown }).command;
  if (typeof command !== "string" || !command.trim()) return false;
  if (/(?:&&|\|\||[;|])/.test(command)) return false;
  return isReadOnlyShellCommand(command);
}

/** Одиночный bash-шаг: одна команда в вызове, без склейки и без heredoc.
 *  Владелец 01.12.2026: после разговора про «по одному» ход всё равно стоил
 *  27 bash-вызовов, каждый — одна правка или одна проверка. Это не серия
 *  чтений, поэтому ловим отдельным счётчиком. */
export function isSingleBashStep(tool: string, args: unknown): boolean {
  const name = String(tool ?? "").toLowerCase();
  if (!SHELL_TOOLS.has(name)) return false;
  if (!args || typeof args !== "object") return false;
  const command = (args as { command?: unknown }).command;
  if (typeof command !== "string") return false;
  const text = command.trim();
  if (!text) return false;
  if (/(?:&&|\|\||[;|])/.test(text)) return false;
  if (/<<|\n|\\\n/.test(text)) return false;
  return true;
}

/** Полный прогон тестов: `npm test`/`pnpm test` без перечня файлов или
 *  `vitest run` без явных тестов. Владелец 02.12.2026: такой прогон (672
 *  файла, каждый импортирует сервер целиком, 28 потоков) занял машину и
 *  поднял loadavg выше 10. Жёсткий отказ живёт в `vitest.config.ts`; здесь —
 *  подсказка в ход, чтобы роль не упиралась в отказ без объяснения. */
// Команда тестов узнаётся в НАЧАЛЕ сегмента (после env-переменных и
// `bash -c`), а не по слову «vitest» где угодно: иначе `rg vitest package.json`
// считался бы прогоном.
const TEST_RUNNER_CALL =
  /^\s*(?:(?:bash|sh|zsh)\s+-c\s+["']?)?(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:(?:npx|bunx|pnpm|yarn|npm)\s+(?:exec\s+|run\s+)?)?(?:vitest|jest)\b|^\s*(?:(?:bash|sh|zsh)\s+-c\s+["']?)?(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/i;
const TEST_FILE_ARG = /[\w./~*-]+\.(?:test|spec)\.[cm]?[jt]sx?/;

export function isFullTestRun(tool: string, args: unknown): boolean {
  const name = String(tool ?? "").toLowerCase();
  if (!SHELL_TOOLS.has(name)) return false;
  if (!args || typeof args !== "object") return false;
  const command = (args as { command?: unknown }).command;
  if (typeof command !== "string" || !command.trim()) return false;
  return command.split(/\s*(?:&&|\|\||[;|\n])\s*/).some((segment) => {
    if (!TEST_RUNNER_CALL.test(segment)) return false;
    if (/--help|\s-h\b|\blist\b/.test(segment)) return false;
    return !TEST_FILE_ARG.test(segment);
  });
}

/** Короткий устойчивый ключ аргументов: одинаковый вызов — одинаковый ключ. */
export function stepDigest(args: unknown): string {
  try {
    const text = JSON.stringify(args ?? {});
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) | 0;
    return (hash >>> 0).toString(36) + ":" + text.length;
  } catch {
    return "unserializable";
  }
}

export class ThrashGuard {
  private readonly options: Required<ThrashGuardOptions>;
  private readonly calls = new Map<string, number>();
  private readStreak = 0;
  private oneByOneStreak = 0;
  private singleStreak = 0;
  private cooldown = 0;
  private fired = 0;

  constructor(options: ThrashGuardOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Сколько раз сторож уже срабатывал в этом ходе. */
  get firedCount(): number {
    return this.fired;
  }

  /**
   * Учесть шаг. Возвращает текст указания для роли или null, если всё в норме.
   */
  observe(event: ThrashEvent): string | null {
    const key = event.tool + "\u0000" + event.argsDigest;
    const repeats = (this.calls.get(key) ?? 0) + 1;
    this.calls.set(key, repeats);

    if (isResearchTool(event.tool, event.args)) this.readStreak += 1;
    else this.readStreak = 0;
    if (isSingleBashStep(event.tool, event.args)) this.singleStreak += 1;
    else this.singleStreak = 0;
    if (isOneByOneRead(event.tool, event.args)) this.oneByOneStreak += 1;
    else if (!isResearchTool(event.tool, event.args)) this.oneByOneStreak = 0;

    if (this.cooldown > 0) {
      this.cooldown -= 1;
      return null;
    }

    if (isFullTestRun(event.tool, event.args)) {
      this.calls.set(key, 0);
      return this.fire(
        "Полный прогон тестов запрещён: 672 файла и 28 потоков кладут машину. " +
          "Гоняй по затронутым файлам: npx vitest run test/<файл>.test.ts --maxWorkers=4.",
      );
    }

    if (repeats >= this.options.repeatLimit) {
      this.calls.set(key, 0);
      return this.fire(
        `Повтор ${repeats} раз — новых данных нет. Скажи вывод и дальше; нет ответа — один вопрос владельцу.`,
      );
    }

    if (this.singleStreak >= this.options.singleStepLimit) {
      this.singleStreak = 0;
      return this.fire(
        "Разведка → скрипт!",
      );
    }

    if (this.oneByOneStreak >= this.options.oneByOneLimit) {
      this.oneByOneStreak = 0;
      return this.fire(
        "Разведка → скрипт! Один запуск вместо команды.",
      );
    }

    if (this.readStreak >= this.options.readStreakLimit) {
      this.readStreak = 0;
      return this.fire(
        "Разведка → скрипт!",
      );
    }

    return null;
  }

  private fire(text: string): string {
    this.cooldown = this.options.cooldownSteps;
    this.fired += 1;
    return text;
  }
}
