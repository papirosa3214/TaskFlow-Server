import fs from "node:fs";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { logGuardHit } from "./guardJournal.js";
import {chainedShellHint,oneByOneReadHint,toolReadBatchHint} from "./refusalHints.js";
import {forgetReads,rememberRead,rememberedReadList,writeReadBatch} from "./refusalAutofix.js";
// Лимит одиночных чтений (владелец 03.12.2026): «мягкий вариант — чтение
// только в пачках». Сторожей-подсказок больше нет (они не влияли), поэтому
// правило держит сам инструмент: первый read-only bash в ходе проходит,
// второй одиночный read-only bash в том же ходе отклоняется с объяснением.
// Явное разрешение — аргумент `no_batch: true` (нужен, когда второе чтение
// действительно зависит от вывода первого и склеить нельзя).
//
// Что считается одиночным чтением: bash без склейки (`;`, `&&`, `||`, `|`) с
// read-only командой (ls, cat, rg, grep, find, head, tail, wc, stat, git log
// и т.п.). Склейка, скрипт, запись и фоновые задания счётчик сбрасывают:
// после них роль уже работает, а не «разведывает».

const SHELL_TOOLS = new Set(["bash", "shell", "host_bash", "run"]);
const TOOL_READS = new Set([
  "read", "read_file", "grep", "glob", "find", "ls",
  "taskflow_host_read", "taskflow_host_ls", "taskflow_host_grep", "taskflow_host_find",
]);

function isNoBatch(args: unknown): boolean {
  return (args as { no_batch?: unknown } | null)?.no_batch === true;
}

/** Одиночный read с явным диапазоном — точечное продолжение поиска, не разведка. */
function targetedToolRead(name: string, args: unknown): boolean {
  if (name !== "read" && name !== "read_file") return false;
  const input = (args ?? {}) as Record<string, unknown>;
  const hasTarget = (typeof input.path === "string" && input.path.trim().length > 0) ||
    (typeof input.file_id === "string" && input.file_id.trim().length > 0);
  const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  return hasTarget && (positive(input.offset) || positive(input.limit));
}
const READ_ONLY = /^(ls|cat|head|tail|wc|stat|file|du|df|pwd|echo|which|type|realpath|readlink|basename|dirname|lsblk|ss|netstat|ps|pgrep|date|uname|id|whoami|env|printenv|jq|yq|sqlite3|git|rg|grep|find|fd|tree|sed|awk|sort|uniq|cut|tr|diff|cmp|md5sum|sha256sum|journalctl|systemctl|curl|wget)\b/;
const READ_ONLY_DENY = /(^|\s)(-i|--in-place|-delete|-exec|-execdir|-ok)\b|\bgit\s+(commit|push|checkout|reset|clean|apply|merge|rebase|add|rm|mv)\b|\b(sudo|rm|mv|cp|tee|truncate|chmod|chown|mkdir|touch|kill|pkill|apt|npm|pnpm|bun|npx|pip|python3?\s+-c)\b/;

export type ReadBatchContext = { role: string; chatId?: string | null };

/**
 * Сколько отдельных команд внутри одного bash-вызова (владелец 05.12.2026:
 * «может запретить склейки вообще»). Считаем по `;`, `&&`, `||` и heredoc
 * `<<'…'`: одна строка в поле command — не одно действие, а десяток, и страж
 * его раньше не видел.
 */
export function shellCommandCount(command: string): number {
  // Heredoc ищем до чистки кавычек: `<<'PY'` — та же последовательность
  // команд в одном вызове, а не одна (владелец 05.12.2026).
  const heredocs = (command.match(/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/g) ?? []).length;
  // Кавычки не считаем: `grep -n "a;b"` — одна команда.
  const text = command
    .trim()
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
  if (!text) return 0;
  const separators = (text.match(/&&|\|\||;/g) ?? []).length;
  return 1 + separators + heredocs;
}

/** `cd <папка> && <одна команда>` — законная оболочка, а не склейка работы. */
export function isOnlyCdChain(command: string): boolean {
  const cd = stripCdPrefix(command);
  if (cd === null) return false;
  return !/(?:&&|\|\||[;|])/.test(cd);
}

/** `cd <папка> && <одна read-only команда>` — та же одиночная разведка,
 *  только с явным переходом. Владелец 04.12.2026: склейка с cd не должна
 *  служить обходом лимита. Возвращает хвост после `&&` либо null. */
export function stripCdPrefix(text: string): string | null {
  const m = /^\s*cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*(.+)$/.exec(text);
  return m ? m[1].trim() : null;
}

/** Read-only одиночная команда без склейки — именно то, что надо упаковать. */
export function isOneByOneShellRead(args: unknown): boolean {
  if (!args || typeof args !== "object") return false;
  const input = args as { command?: unknown };
  if (typeof input.command !== "string") return false;
  const raw = input.command.trim();
  if (!raw) return false;
  const text = stripCdPrefix(raw) ?? raw;
  if (/(?:&&|\|\||[;|])/.test(text)) return false;
  if (raw.includes("&&") && stripCdPrefix(raw) === null) return false;
  if (/(^|\s)>&?\s*\S|<\s*\(/.test(text)) return false;
  if (READ_ONLY_DENY.test(text)) return false;
  return text.split(/\s+/).some((word, index) => index === 0 && READ_ONLY.test(word));
}

/**
 * Счётчик чтений одного хода. Один экземпляр на ход; в чате — на пару
 * (роль, чат), в карточке — на запуск.
 */
export class ReadBatchGuard {
  private reads = 0;
  /** Скрипт-пачка, собранная в этом вызове: обёртка исполнит её вместо роли. */
  lastBatch: string | null = null;

  /** Собрать пачку из чтений хода; null — собирать нечего. */
  private batchFor(scope: { role: string; scope: string }): string | null {
    // Текущая команда уже лежит в памяти хода (rememberRead выше): добавлять
    // её снова нельзя — она попадала в скрипт дважды.
    const batch = writeReadBatch(rememberedReadList(scope));
    if (!batch) return null;
    grantRoleAccess(batch, "r-x");
    return batch;
  }

  constructor(private readonly context: ReadBatchContext) {}

  /** Роль и чат — для записи срабатываний в журнал сторожей. */
  get role(): string {
    return this.context.role;
  }

  get chatId(): string | null | undefined {
    return this.context.chatId;
  }

  /** Сколько одиночных чтений уже прошло в этом ходе. */
  get count(): number {
    return this.reads;
  }

  /**
   * Проверка перед исполнением bash. Возвращает текст отказа или null.
   * Разрешение `no_batch: true` считается как «роль осознанно читает ещё раз»:
   * оно не сбрасывает счётчик, но и не отклоняется.
   */
  check(tool: string, args: unknown): string | null {
    const name = String(tool ?? "").toLowerCase();
    if (TOOL_READS.has(name)) {
      // Лимит одиночных чтений — только у Помощника в чате; карточки и другие роли не меняются.
      if (this.context.role !== "secretary" || !this.context.chatId) return null;
      if (isNoBatch(args)) return null;
      if (targetedToolRead(name, args)) return null;
      this.reads += 1;
      return this.reads <= 1 ? null : toolReadBatchHint();
    }
    if (!SHELL_TOOLS.has(name)) return null;
    const command = typeof (args as { command?: unknown } | null)?.command === "string"
      ? String((args as { command: string }).command)
      : "";
    // Склейки запрещены всем ролям (владелец 05.12.2026): один bash — одно
    // действие. Разрешена только оболочка `cd папка && одна команда`.
    // Отказ приходит ДО запуска — лишнего похода к модели нет.
    if (command && !isOnlyCdChain(command) && shellCommandCount(command) > 1) {
      return chainedShellHint();
    }
    // Лимит чтений — только у секретаря (владелец 03.12.2026).
    if (this.context.role !== "secretary") return null;
    if (isNoBatch(args)) return null;
    if (!isOneByOneShellRead(args)) {
      // Любой скрипт/пакет/запись внутри хода не обнуляют серию одиночных
      // чтений: иначе цикл «5 одиночных → скрипт → 5 одиночных» обходит лимит.
      return null;
    }
    // Запоминаем одиночные чтения хода: если роль повторит ошибку, сервер
    // соберёт из них одну пачку и выполнит сам (владелец 09.12.2026).
    const scope = { role: this.context.role, scope: this.context.chatId ?? "chat" };
    rememberRead(scope, command);
    this.reads += 1;
    if (this.reads <= 1) return null;
    // На второй раз роль не ждёт подсказки: сервер сам собирает пачку,
    // исполняет её и отдаёт готовый вывод (владелец 09.12.2026).
    const batch = this.batchFor(scope);
    if (batch) {
      forgetReads(scope);
      // Счётчик не обнуляем: сервер собрал пачку, но серия одиночных чтений
      // в этом ходу уже была — следующая одиночная попытка будет отклонена.
      this.lastBatch = batch;
      return null;
    }
    return oneByOneReadHint();
  }
}

/** Пользователь, под которым исполняется bash роли (localRoleOperations.ts). */
function roleUser(): string {
  return process.env.TASKFLOW_ROLE_USER || "tfrole";
}

/** Дать пользователю роли ровно нужный доступ через ACL, не меняя mode bits.
 *  Владелец 08.12.2026: скрипт создавался 0700 от taskflow, а bash роли идёт под
 *  tfrole — каждый склейка падала с Permission denied. Каталог — только
 *  проход (--x), скрипт — чтение и запуск (r-x); посторонние по-прежнему
 *  не имеют доступа. Ошибка setfacl не должна ломать вызов. */
function grantRoleAccess(target: string, perms: "--x" | "r-x"): void {
  try {
    execFileSync("setfacl", ["-m", `u:${roleUser()}:${perms}`, target], { stdio: "ignore" });
  } catch {
    // Нет setfacl или ФС без ACL — оставляем прежние права.
  }
}

/** Многострочный `python -c "…"` — в файл и запуск файлом (владелец 10.12.2026).
 *  Кавычки внутри такого тела ломались на разборе zsh (`= not found`,
 *  `no matches found`), а `import` с переносом строки не переживал передачу
 *  аргументом. Файл убирает и то, и другое: интерпретатор читает его сам. */
export function inlineScriptCommand(interp: string, body: string, dir = process.env.TASKFLOW_CHAIN_DIR || "/tmp/taskflow-chain"): { command: string; note: string } {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Каталог чужой (TASKFLOW_CHAIN_DIR) — права не наша забота.
  }
  grantRoleAccess(dir, "--x");
  const ext = interp.startsWith("python") ? "py" : interp === "node" ? "mjs" : "sh";
  const hash = crypto.createHash("sha1").update(interp + "\0" + body).digest("hex").slice(0, 12);
  const scriptPath = `${dir}/inline-${hash}.${ext}`;
  fs.writeFileSync(scriptPath, body.endsWith("\n") ? body : body + "\n", { mode: 0o700 });
  try {
    fs.chmodSync(scriptPath, 0o700);
  } catch {
    // Права выставил writeFileSync — отказ chmod запуску не мешает.
  }
  grantRoleAccess(scriptPath, "r-x");
  return {
    command: `${interp} ${scriptPath} ; rm -f ${scriptPath}`,
    note: `Однострочник с -c развёрнут в файл ${scriptPath}: кавычки и переносы больше не ломаются.`,
  };
}

/** Склейка — в файл-скрипт (владелец 05.12.2026): в вызове одна команда,
 *  а последовательность видна целиком в файле, а не портянкой в аргументе. */
export function writeChainScript(command: string, dir = process.env.TASKFLOW_CHAIN_DIR || "/tmp/taskflow-chain"): string {
  // Каталог и файл — только владельцу и пользователю роли (CWE-377/532): в
  // скрипт попадает произвольная команда роли, и чужой пользователь машины не
  // должен её прочитать или подменить. mode у mkdirSync/writeFileSync действует
  // лишь при создании, поэтому уже существующие объекты доводим chmod'ом.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Каталог чужой (например, задан TASKFLOW_CHAIN_DIR) — не наша забота.
  }
  grantRoleAccess(dir, "--x");
  const hash = crypto.createHash("sha1").update(command).digest("hex").slice(0, 12);
  const scriptPath = `${dir}/chain-${hash}.sh`;
  fs.writeFileSync(scriptPath, `#!/usr/bin/env bash\nset -uo pipefail\n${command}\n`, { mode: 0o700 });
  try {
    fs.chmodSync(scriptPath, 0o700);
  } catch {
    // Права уже выставил writeFileSync; отказ chmod не мешает запуску.
  }
  grantRoleAccess(scriptPath, "r-x");
  return scriptPath;
}

/** Обернуть bash-инструмент лимитом; другие инструменты возвращаются как есть. */
export function withReadBatchLimit<T extends { name: string; execute: (...args: any[]) => any }>(
  tool: T,
  guard: ReadBatchGuard,
): T {
  const toolName = String(tool.name).toLowerCase();
  if (TOOL_READS.has(toolName)) {
    return {
      ...tool,
      execute: async (id: string, args: any, ...rest: any[]) => {
        const hint = guard.check(toolName, args);
        if (hint) {
          logGuardHit({ guard: "readBatch", text: hint, trigger: toolName + " " + JSON.stringify(args ?? {}).slice(0, 180), role: guard.role, chatId: guard.chatId });
          throw new Error(hint);
        }
        return tool.execute(id, args, ...rest);
      },
    } as T;
  }
  if (!SHELL_TOOLS.has(toolName)) return tool;
  return {
    ...tool,
    execute: async (id: string, args: any, ...rest: any[]) => {
      const command = typeof args?.command === "string" ? args.command.trim() : "";
      // Частую одиночную разведку сразу ведём готовым скриптом: роль получает
      // тот же результат, но одним вызовом и с проверкой из scripts/.
      const ready = command ? scriptForOneByOne(command) : null;
      if (ready) {
        logGuardHit({ guard: "scriptSubstitution", text: ready.note, trigger: command.slice(0, 200), role: guard.role, chatId: guard.chatId });
        return tool.execute(id, { ...args, command: ready.command }, ...rest);
      }
      // `sed -n 'A,Bp' файл` и `head -n N файл` — то же, что `read` с offset/limit:
      // отдаём текст сами, без запуска bash и без лишнего похода к модели.
      const slice = command ? readSliceFor(command) : null;
      if (slice) {
        try {
          const lines = fs.readFileSync(slice.path, "utf8").split("\n");
          const from = Math.max(0, slice.offset - 1);
          const text = lines.slice(from, from + slice.limit).join("\n");
          return { content: [{ type: "text", text }], details: { readAs: "slice", path: slice.path, offset: slice.offset, limit: slice.limit } };
        } catch {
          // Файла нет или нет прав — тогда обычный bash, как роль и просила.
        }
      }
      // Отказ не ставим: подсказка в тексте дороже лишнего круга, а работа
      // роли не должна останавливаться (владелец 04.12.2026).
      guard.lastBatch = null;
      const hint = guard.check(tool.name, args);
      if (!hint && guard.lastBatch) {
        const batchPath = guard.lastBatch;
        guard.lastBatch = null;
        logGuardHit({ guard: "readBatch", text: `пачка из чтений хода: ${batchPath}`, trigger: command.slice(0, 200), role: guard.role, chatId: guard.chatId });
        const ran = await tool.execute(id, { ...args, command: `bash ${batchPath}` }, ...rest);
        return withHint(ran, `Одиночные чтения собраны в один скрипт и исполнены: ${batchPath}`);
      }
      if (hint) {
        const chained = /Склейка команд отклонена/.test(hint);
        // Не отказ, а готовый скрипт (владелец 05.12.2026): последовательность
        // уходит в файл, роль видит путь и результат одного запуска.
        if (chained) {
          try {
            const scriptPath = writeChainScript(command);
            logGuardHit({ guard: "chainedShell", text: `Склейка исполнена скриптом ${scriptPath}`, trigger: command.slice(0, 200), role: guard.role, chatId: guard.chatId });
            const ran = await tool.execute(id, { ...args, command: `bash ${scriptPath}` }, ...rest);
            return withHint(ran, `Склейка исполнена одним скриптом: ${scriptPath}`);
          } catch (error) {
            // Файл-скрипт не записался — тогда честный отказ, а не молчаливый запуск.
            logGuardHit({ guard: "readBatch", text: hint, trigger: command.slice(0, 200), role: guard.role, chatId: guard.chatId });
            return { content: [{ type: "text", text: `${hint} (файл-скрипт не создался: ${error instanceof Error ? error.message : String(error)})` }], details: { refused: "chainedShell" } };
          }
        }
        logGuardHit({ guard: "readBatch", text: hint, trigger: command.slice(0, 200), role: guard.role, chatId: guard.chatId });
      }
      // Отказ переписан в готовый скрипт — исполняем именно его: роль получает
      // результат обоих чтений, а не просьбу повторить (владелец 09.12.2026).
      const batched = hint ? /Одиночное чтение собрано в один скрипт: (\S+)/.exec(hint) : null;
      if (batched) {
        logGuardHit({ guard: "readBatch", text: hint ?? "", trigger: command.slice(0, 200), role: guard.role, chatId: guard.chatId });
        const ran = await tool.execute(id, { ...args, command: `bash ${batched[1]}` }, ...rest);
        return withHint(ran, hint ?? "");
      }
      const result = await tool.execute(id, args, ...rest);
      return hint ? withHint(result, hint) : result;
    },
  } as T;
}


/**
 * Чтение куска файла вместо одиночных `sed -n 'A,Bp' файл` и `head -n N файл`
 * (владелец 04.12.2026: «делай sed→read»). За два дня таких вызовов было 92 —
 * это самая частая одиночная разведка после поиска, и ровно то, для чего у роли
 * есть инструмент `read` с offset/limit.
 *
 * Возвращает текст куска или null, если команда не про простое чтение файла:
 * строки нумеруем как read (с 1), лимит — как у самого read.
 */
export function readSliceFor(command: string): { path: string; offset: number; limit: number } | null {
  const text = command.trim();
  const sed = /^sed\s+-n\s*["']?(\d+)\s*,\s*(\d+)p["']?\s+(\S+)\s*$/.exec(text);
  if (sed) {
    const from = Number(sed[1]);
    const to = Number(sed[2]);
    if (from >= 1 && to >= from) return { path: sed[3], offset: from, limit: Math.min(to - from + 1, 2000) };
  }
  const head = /^head\s+-n\s*(\d+)\s+(\S+)\s*$/.exec(text);
  if (head) {
    const n = Number(head[1]);
    if (n >= 1) return { path: head[2], offset: 1, limit: Math.min(n, 2000) };
  }
  return null;
}

/**
 * Подходящий готовый скрипт вместо отказа (владелец 04.12.2026: «пусть
 * исполняется скрипт, а не отказ»).
 *
 * Решение узкое и предсказуемое: перехватываем только две частые одиночные
 * разведки, где замена очевидна и не меняет смысл —
 *   `sqlite3 <база> "SQL"`  → roles/secretary/scripts/db-query.sh "<SQL>"
 *   `npx vitest run <файлы>` → roles/secretary/scripts/server-tests.sh <имена>
 * Всё остальное исполняется как просила роль, но получает приписку о готовом
 * скрипте: отказ дороже, чем подсказка.
 */
export function scriptForOneByOne(text: string): { command: string; note: string } | null {
  // Общий каталог скриптов всех ролей (владелец 04.12.2026): одна копия,
  // подмена и правила одни для всех (раньше жил в папке секретаря).
  const scripts = "~/taskflow/shared/scripts";
  // `timeout N <команда>` и `cd <папка> && <команда>` — оболочка вокруг той же
  // одиночной разведки, а не повод её пропустить.
  let body = text.trim();
  // Снимаем оболочку в любом порядке и любое число раз: cd … && timeout N …
  for (let i = 0; i < 4; i++) {
    const t = /^timeout\s+\d+\s+(.+)$/.exec(body);
    const cd = stripCdPrefix(body);
    if (t) body = t[1].trim();
    else if (cd) body = cd;
    else break;
  }

  // `python -c "…"` / `python3 -c` и `bash -c "…"` с многострочным телом:
  // владелец 10.12.2026 — 172 ошибки за месяц из-за кавычек и zsh-разбора.
  // Тело уходит в файл, запускается интерпретатором, файл удаляется.
  const inline = /^(python3?|node|bash|sh)\s+-c\s+(['"])([\s\S]*)\2\s*$/.exec(body);
  if (inline && inline[3].includes("\n")) {
    return inlineScriptCommand(inline[1], inline[3]);
  }

  // Флаги sqlite3 (`-readonly`, `-separator ","`, `-csv`) снимаем: db-query.sh
  // сам открывает базу на чтение и умеет csv и свой разделитель. Разбор по
  // токенам с учётом кавычек: у флагов бывают значения, регулярка «где база»
  // ломалась на `-separator "," ~/x.db` (04.12.2026).
  if (/^sqlite3\b/.test(body)) {
    const tokens = body.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const sql = tokens.length ? tokens[tokens.length - 1] : "";
    const dbFile = [...tokens].reverse().find((t, i) => i > 0 && !t.startsWith("-")) ?? "";
    if (/^["']/.test(sql) && dbFile) {
      const query = sql.slice(1, -1).replace(/"/g, '\\"');
      const csv = tokens.some((t) => t === "-csv" || t === "-separator") ? " -csv" : "";
      return { command: `bash ${scripts}/db-query.sh${csv} "${query}"`, note: "Исполнено готовым db-query.sh вместо одиночного sqlite3." };
    }
  }

  const vitest = /^npx\s+vitest\s+run\s+(.+)$/.exec(body);
  if (vitest && !/\s--/.test(vitest[1])) {
    const names = vitest[1].trim().split(/\s+/).map((f) => f.replace(/^server\/test\//, "").replace(/\.test\.ts$/, "")).join(" ");
    return { command: `bash ${scripts}/server-tests.sh ${names}`, note: "Исполнено готовым server-tests.sh вместо одиночного vitest." };
  }

  // Поиск по коду и по роли — code-find.sh: файлы, совпадения и счёт одним вызовом.
  // Флаги -C/-n/-l/-r/-i снимаем: code-find.sh сам решает, что показать.
  const grep = /^(?:rg|grep)\s+(?:-[A-Za-z]+(?:\s+\d+)?\s+)*("[^"]+"|'[^']+'|\S+)\s+(\S+)\s*$/.exec(body);
  if (grep && !/[|;]/.test(body)) {
    const pat = grep[1].replace(/^["']|["']$/g, "");
    const where = grep[2];
    const area = /TaskFlowNativeBuild/.test(where) ? "nat"
      : /\/server\/|New-Todoist-live/.test(where) ? "server"
      : /\/roles\//.test(where) ? "roles" : where;
    return { command: `bash ${scripts}/code-find.sh "${pat}" ${area}`, note: "Исполнено готовым code-find.sh вместо одиночного поиска." };
  }

  // Клиент на Mac: частые вопросы одним вызовом mac-client.sh.
  if (/^ssh\s+(?:-[\w-]+\s+)*mac\s/.test(body)) {
    const inner = body;
    if (/git\s+status/.test(inner)) return { command: `bash ${scripts}/mac-client.sh status`, note: "Исполнено готовым mac-client.sh status." };
    const logN = /git\s+log\s+-n\s*(\d+)/.exec(inner);
    if (logN) return { command: `bash ${scripts}/mac-client.sh log ${logN[1]}`, note: "Исполнено готовым mac-client.sh log." };
    // Чтение одного файла клиента (cat/head/sed) — mac-client.sh cat.
    const one = /(?:cat|head\s+-n\s*\d+|sed\s+-n\s*['"]?\d+,\d+p['"]?)\s+(?:--\s+)?([\w./+-]+\.(?:swift|md|py|json|yml|yaml|sh))/.exec(inner);
    if (one) return { command: `bash ${scripts}/mac-client.sh cat ${one[1]}`, note: "Исполнено готовым mac-client.sh cat." };
    // Логические проверки клиента — mac-client.sh tests.
    if (/Tools\/test_chat_(?:message_v1_render_bridge|v1_live_store)\.py/.test(inner))
      return { command: `bash ${scripts}/mac-client.sh tests`, note: "Исполнено готовым mac-client.sh tests." };
    // Незакоммиченный диф клиента — mac-client.sh diff.
    if (/git\s+diff(?!\s+--stat)/.test(inner))
      return { command: `bash ${scripts}/mac-client.sh diff`, note: "Исполнено готовым mac-client.sh diff." };
  }

  // Git сервера: состояние, диф, история — git-summary.sh.
  if (/\bgit\s+(?:diff|log|status|show)\b/.test(body) && !/\bgit\s+(?:add|commit|push|checkout|reset|worktree|revert)\b/.test(body)) {
    const files = /\bgit\s+diff\s+(?:--\s+)?((?:[\w./@+-]+\s*)+)$/.exec(body);
    const where = files?.[1]?.trim();
    if (/git\s+diff/.test(body) && where && !/^--/.test(where))
      return { command: `bash ${scripts}/git-summary.sh ${where}`, note: "Исполнено готовым git-summary.sh (диф по файлам)." };
    const logN = /git\s+log\s+-{1,2}n?\s*-?(\d+)?/.exec(body);
    if (/git\s+log/.test(body) && logN?.[1])
      return { command: `bash ${scripts}/git-summary.sh --log ${logN[1]}`, note: "Исполнено готовым git-summary.sh --log." };
    const show = /git\s+show\s+(?:--stat\s+)?([0-9a-f]{7,40})/.exec(body);
    if (show)
      return { command: `bash ${scripts}/git-summary.sh --show ${show[1]}`, note: "Исполнено готовым git-summary.sh --show." };
    if (/git\s+(?:status|diff)\b/.test(body) && !/\bshow\b|--log/.test(body))
      return { command: `bash ${scripts}/git-summary.sh`, note: "Исполнено готовым git-summary.sh вместо одиночной git-команды." };
  }

  // Типы и тесты сервера — server-check.sh.
  if (/tsc\s+--noEmit/.test(body))
    return { command: `bash ${scripts}/server-check.sh --types`, note: "Исполнено готовым server-check.sh --types." };
  return null;
}

/** Дописать подсказку к результату инструмента, не меняя сам вывод. */
function withHint(result: any, hint: string): any {
  const line = `\n\n[сторож вызовов] ${hint}`;
  if (typeof result === "string") return result + line;
  if (result && Array.isArray(result.content)) {
    return { ...result, content: [...result.content, { type: "text", text: line.trim() }] };
  }
  return result;
}
