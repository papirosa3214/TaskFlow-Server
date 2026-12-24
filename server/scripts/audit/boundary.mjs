#!/usr/bin/env node
// Граница нового дерева `src/chat-core/` (владелец 01.12.2026).
//
// Зачем: старое дерево выключали, а не удаляли, потому что всё связано кольцом
// из 75 файлов. Здесь граница обратная: **внутрь можно, наружу нельзя**. Файл
// из `chat-core/` не может тянуть ничего из старого дерева — значит, узел
// можно удалить, не задев остальные 74.
//
// Проверяет и называет числами:
//   1. импорт из `chat-core` наружу — запрет (разрешены только `node:` модули
//      из короткого списка: они не тянут за собой проект);
//   2. прямой доступ к базе, файлам, процессу и часам внутри логики — запрет;
//   3. бюджет: весь `chat-core` ≤ 3000 строк, один файл ≤ 400;
//   4. у каждого модуля есть тест рядом (`<имя>.test.ts`);
//   5. периметр: кто снаружи ещё импортирует `chat-core` — сколько таких мест
//      осталось на старой стороне (это и есть размер оставшейся работы).
//
// Чего скрипт НЕ делает: он не проверяет смысл (правильно ли роль отвечает).
// Его дело — форма: граница, бюджет, наличие теста.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// Корень можно подменить ради теста самого скрипта: настоящий живой сервер
// для проверки правил не нужен.
const SERVER = process.env.TASKFLOW_BOUNDARY_SERVER
  ? resolve(process.env.TASKFLOW_BOUNDARY_SERVER)
  : resolve(HERE, "..", "..");
const SRC = join(SERVER, "src");
const CORE = join(SRC, "chat-core");

/** Максимум, который агент читает целиком, не умирая от контекста. */
export const BUDGET = { totalLines: 3000, fileLines: 400 };

/** Что разрешено тянуть из стандартной библиотеки: ничего, что тянет проект. */
export const ALLOWED_BUILTINS = new Set(["node:crypto"]);

/** Пакеты, без которых не живёт тест рядом с кодом. Только для `*.test.ts`. */
export const ALLOWED_TEST_PACKAGES = new Set(["vitest"]);

/** Признаки прибитости: логика не должна знать ни о базе, ни о часах. */
export const IMPURE = [
  { mark: /\bfrom\s+["'](\.\.\/)*(db|fs|node:fs|child_process|node:child_process)["']/, label: "импорт базы/файлов/процесса" },
  { mark: /\bdb\s*\.\s*prepare\s*\(/, label: "db.prepare" },
  { mark: /\bprocess\s*\.\s*env\b/, label: "process.env" },
  { mark: /\bnew\s+Date\s*\(\s*\)/, label: "new Date() без аргумента" },
  { mark: /\bDate\s*\.\s*now\s*\(\s*\)/, label: "Date.now()" },
];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out;
}

/** Импорты файла: только статические, по началу строки от `import`/`export … from`. */
export function importsOf(text) {
  const out = [];
  const re = /^\s*(?:import|export)\b[^;\n]*?from\s+["']([^"']+)["']/gm;
  let m;
  while ((m = re.exec(text))) out.push(m[1]);
  const side = /^\s*import\s+["']([^"']+)["']/gm;
  while ((m = side.exec(text))) out.push(m[1]);
  return out;
}

/** Проверка одного модуля: граница наружу, прибитость, тест рядом. */
export function checkModule(path, text, allPaths) {
  const problems = [];
  const isTest = path.endsWith(".test.ts");
  for (const spec of importsOf(text)) {
    if (spec.startsWith(".")) {
      const target = resolve(dirname(path), spec);
      const inside = !relative(CORE, target).startsWith("..");
      if (!inside) problems.push(`импорт наружу: ${spec}`);
      continue;
    }
    if (spec.startsWith("node:")) {
      if (!ALLOWED_BUILTINS.has(spec)) problems.push(`запрещённый модуль Node: ${spec}`);
      continue;
    }
    if (isTest && ALLOWED_TEST_PACKAGES.has(spec)) continue;
    problems.push(`внешний пакет: ${spec}`);
  }
  if (!isTest) {
    for (const rule of IMPURE) {
      if (rule.mark.test(text)) problems.push(`прибито: ${rule.label}`);
    }
    // `ports/` — только обещания (интерфейсы и типы), исполнять нечего:
    // тест им не нужен, проверяются реализации в старом дереве.
    const needsTest = !relative(CORE, path).startsWith("ports");
    const sibling = path.replace(/\.ts$/, ".test.ts");
    if (needsTest && !allPaths.has(sibling)) problems.push("нет теста рядом (README, правило 3)");
  }
  return problems;
}

/** Периметр: кто снаружи импортирует `chat-core`. */
export function perimeter(files) {
  const inside = [];
  const outside = [];
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    const rel = relative(SERVER, path);
    if (!relative(CORE, path).startsWith("..")) {
      inside.push(rel);
      continue;
    }
    for (const spec of importsOf(text)) {
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(path), spec);
      if (!relative(CORE, target).startsWith("..")) outside.push({ from: rel, to: relative(SERVER, target) });
    }
  }
  return { inside, outside };
}

function main() {
  let files;
  try {
    files = walk(SRC).filter((p) => p.endsWith(".ts"));
  } catch {
    console.error(`[boundary] нет папки ${CORE} — дерево ещё не заведено`);
    return 0;
  }
  const coreFiles = files.filter((p) => !relative(CORE, p).startsWith(".."));
  if (!coreFiles.length) {
    console.log("[boundary] в chat-core пока нет файлов");
    return 0;
  }
  const allPaths = new Set(coreFiles);
  let totalLines = 0;
  const violations = [];
  for (const path of coreFiles) {
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n").length;
    totalLines += lines;
    const rel = relative(SERVER, path);
    if (lines > BUDGET.fileLines) violations.push(`${rel}: ${lines} строк > ${BUDGET.fileLines}`);
    for (const problem of checkModule(path, text, allPaths)) violations.push(`${rel}: ${problem}`);
  }
  const { outside } = perimeter(files);
  console.log(
    `[boundary] chat-core: ${coreFiles.length} файлов, ${totalLines} строк ` +
      `(бюджет ${BUDGET.totalLines}); снаружи тянут ${outside.length} мест`,
  );
  if (totalLines > BUDGET.totalLines) {
    violations.push(`chat-core целиком: ${totalLines} строк > ${BUDGET.totalLines}`);
  }
  if (!violations.length) {
    console.log("[boundary] граница цела");
    return 0;
  }
  for (const row of violations) console.error(`[boundary] НАРУШЕНИЕ: ${row}`);
  console.error(
    "[boundary] Правило: внутрь можно, наружу нельзя. Нужна база или часы —\n" +
      "         объяви порт внутри chat-core/ports и реализуй его в старом дереве.",
  );
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main());
}
