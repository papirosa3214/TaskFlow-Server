#!/usr/bin/env node
/**
 * test-map.mjs — статическая карта «серверный код → тесты».
 *
 * Отвечает на один вопрос: какие модули `src/` не импортирует ни один тест.
 *
 * Как работает:
 *   1. берёт тестовые файлы (`test/**\/*.test.ts` и лежащие рядом с кодом
 *      `src/**\/*.test.ts`);
 *   2. вытаскивает из них относительные импорты регулярками (без typescript
 *      и без запуска самого кода);
 *   3. идёт по относительным импортам внутри `test/` (helpers, локальные
 *      модули тестов) вглубь, чтобы не потерять `src`, который тянет хелпер;
 *      внутрь `src/` НЕ идёт — иначе `import "../src/index.js"` в интеграционном
 *      тесте «покрыл» бы весь сервер;
 *   4. строит обратный индекс `src`-модуль → тесты.
 *
 * Это НЕ покрытие выполнения: тест может импортировать модуль и не проверять
 * ни одной его ветки, а может проверять его косвенно через интеграционный тест
 * другого модуля. «Нет теста» здесь значит только «нет статической ссылки».
 *
 * Только чтение файлов: ничего не запускает, в `src/` и `test/` не пишет.
 *
 * Запуск:  node scripts/audit/test-map.mjs            (отчёт в docs/ корня репозитория, сводка в stdout)
 *          node scripts/audit/test-map.mjs --stdout   (только сводка, файл не трогать)
 *
 * Отчёт: `docs/2026-12-01-test-map.md` — рядом с остальными отчётами приборов
 * (`inventory.py`, `code-map.mjs`).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(SCRIPT_DIR, "../..");
const SRC = path.join(SERVER, "src");
const TEST = path.join(SERVER, "test");
// Отчёты приборов лежат в `docs/` КОРНЯ репозитория — рядом с inventory.py
// и code-map.mjs (`server/docs/` — рабочие заметки по подсистемам, не отчёты).
const DOC = path.resolve(SERVER, "..", "docs", "2026-12-01-test-map.md");
const MAX_REPORT_LINES = 200;

const rel = (p) => path.relative(SERVER, p).split(path.sep).join("/");

// ── сбор файлов ──────────────────────────────────────────────────────────────

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith("._")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const isTestFile = (p) => p.endsWith(".test.ts") || p.endsWith(".test.mts");

const srcFiles = walk(SRC).filter((p) => p.endsWith(".ts"));
const srcModules = srcFiles.filter((p) => !isTestFile(p));
const testFiles = [
  ...walk(TEST).filter(isTestFile),
  ...srcFiles.filter(isTestFile),
];

const lineCount = (p) => {
  const text = fs.readFileSync(p, "utf8");
  if (!text) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
};

// ── разбор импортов ──────────────────────────────────────────────────────────

const SPEC_PATTERNS = [
  // `import x from "…"` / `import type {a} from "…"` / `export * from "…"` / `import "…"`,
  // в том числе многострочный (`import {\n a,\n b,\n} from "…"`). Строка обязана
  // начинаться с import/export — поэтому закомментированный `// import …` не считается.
  // Класс `[^;'"`]` не даёт перепрыгнуть через `;` или чужую строку: без него
  // первое же `export function` утащило бы в себя далёкий `from "…"`.
  /^[ \t]*(?:import|export)\s+(?:(?:type\s+)?[^;'"`]*?\bfrom\s+)?["']([^"'\n]+)["']/gm,
  /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g, // динамический import()
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g, // require()
];

// Блочные комментарии НЕ вырезаем: открыватор встречается в обычных строках
// (refspec `refs/heads/roles/*`), и вырезание «от открыватора до закрыватора»
// съедало настоящие импорты. Импорт, завёрнутый в блочный комментарий, поэтому
// может посчитаться — редкий случай, отчёт этого не скрывает.
function extractImports(file) {
  const text = fs.readFileSync(file, "utf8");
  const specs = new Set();
  for (const re of SPEC_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) specs.add(m[1]);
  }
  return [...specs];
}

/** Расширение `.js` в импортах — это NodeNext-стиль поверх `.ts`. */
function resolveSpec(spec, fromFile) {
  if (!spec.startsWith(".")) return null; // пакет, node:, алиас — не наш случай
  const base = path.resolve(path.dirname(fromFile), spec);
  const ext = path.extname(base);
  const candidates =
    ext === ".js" || ext === ".mjs" || ext === ".ts" || ext === ".tsx"
      ? [
          base.slice(0, -ext.length) + ".ts",
          base.slice(0, -ext.length) + ".tsx",
          base.slice(0, -ext.length) + ".js",
          base,
        ]
      : [base + ".ts", base + ".tsx", base, path.join(base, "index.ts")];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* нет такого — пробуем следующий */
    }
  }
  return null;
}

// ── обратный индекс src-модуль → тесты ───────────────────────────────────────

const coveredBy = new Map(); // srcModule(rel) -> Set<testFile(rel)>
const unresolved = []; // относительные импорты, которые не нашли файл

const srcHas = (p) => p === SRC || p.startsWith(SRC + path.sep);

function link(srcFile, testFile) {
  const key = rel(srcFile);
  if (!coveredBy.has(key)) coveredBy.set(key, new Set());
  coveredBy.get(key).add(rel(testFile));
}

/**
 * Обход от теста по относительным импортам. Внутрь `src/` не заходим:
 * транзитивные зависимости исходников покрытием не считаются.
 */
function collect(testFile) {
  const seen = new Set();
  const queue = [{ file: testFile, depth: 0 }];
  while (queue.length) {
    const { file, depth } = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of extractImports(file)) {
      const target = resolveSpec(spec, file);
      if (!target) {
        if (spec.startsWith(".")) unresolved.push({ from: rel(file), spec });
        continue;
      }
      if (srcHas(target)) {
        if (!isTestFile(target)) link(target, testFile);
        continue; // внутрь src не идём
      }
      if (depth < 3) queue.push({ file: target, depth: depth + 1 });
    }
  }
}

testFiles.forEach(collect);

const testsWithSrc = [];
const testsWithoutSrc = [];
for (const t of testFiles) {
  const hit = [...coveredBy.values()].some((set) => set.has(rel(t)));
  (hit ? testsWithSrc : testsWithoutSrc).push(t);
}

// ── размеры и группировка ────────────────────────────────────────────────────

const lineCache = new Map();
const lines = (p) => {
  const key = rel(p);
  if (!lineCache.has(key)) lineCache.set(key, lineCount(p));
  return lineCache.get(key);
};

const srcIndex = srcModules.map((p) => ({
  file: rel(p),
  abs: p,
  lines: lines(p),
  tests: [...(coveredBy.get(rel(p)) ?? [])].sort(),
}));

const untested = srcIndex
  .filter((m) => m.tests.length === 0)
  .sort((a, b) => b.lines - a.lines);

// chat-область: chat*.ts в любом каталоге src + весь src/lib/chatV1
const isChat = (file) => {
  if (file.startsWith("src/lib/chatV1/")) return true;
  const base = file.slice(file.lastIndexOf("/") + 1);
  return base.startsWith("chat") && base.endsWith(".ts");
};
const chatModules = srcIndex.filter((m) => isChat(m.file)).sort((a, b) => b.lines - a.lines);
const chatUntested = chatModules.filter((m) => m.tests.length === 0);

const coLocatedOnly = srcIndex.filter(
  (m) => m.tests.length > 0 && m.tests.every((t) => t.startsWith("src/")),
);

// модули без тестов, сгруппированные по папке
const groupByDir = (items) => {
  const groups = new Map();
  for (const m of items) {
    const dir = m.file.slice(0, m.file.lastIndexOf("/")) || "src";
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(m);
  }
  return [...groups.entries()].sort((a, b) => {
    const sum = (xs) => xs.reduce((s, m) => s + m.lines, 0);
    return sum(b[1]) - sum(a[1]) || a[0].localeCompare(b[0]);
  });
};

// ── сводка ───────────────────────────────────────────────────────────────────

const pct = (a, b) => (b === 0 ? "0" : ((a / b) * 100).toFixed(1));
const totalLines = srcIndex.reduce((s, m) => s + m.lines, 0);
const untestedLines = untested.reduce((s, m) => s + m.lines, 0);
const chatUntestedLines = chatUntested.reduce((s, m) => s + m.lines, 0);

const summary = [
  `модулей src (без *.test.ts): ${srcIndex.length}, строк ${totalLines}`,
  `из них без статической ссылки из тестов: ${untested.length} (${pct(untested.length, srcIndex.length)}%), строк ${untestedLines}`,
  `  в том числе chat* / chatV1: ${chatUntested.length} из ${chatModules.length} chat-модулей, строк ${chatUntestedLines}`,
  `тестовых файлов: ${testFiles.length} (test/: ${testFiles.filter((t) => rel(t).startsWith("test/")).length}, рядом с кодом в src/: ${testFiles.filter((t) => rel(t).startsWith("src/")).length})`,
  `тестов без импортов из src: ${testsWithoutSrc.length}`,
  `нераспознанных относительных импортов: ${unresolved.length}`,
];

// ── отчёт ────────────────────────────────────────────────────────────────────

function buildReport() {
  const out = [];
  const push = (line = "") => out.push(line);

  push("# Карта тестов сервера: что проверяется, что нет");
  push();
  push("Сгенерировано `scripts/audit/test-map.mjs` — перегенерировать, правки руками не нужны.");
  push();
  push("**Что это.** Статический разбор импортов: скрипт читает тестовые файлы, вытаскивает");
  push("регулярками относительные импорты (`import`/`export from`/`import()`/`require`) и строит");
  push("обратный индекс «модуль `src/` → тесты, которые его импортируют». `typescript` не");
  push("используется, разбор регулярками — экзотический синтаксис импорта может быть пропущен.");
  push();
  push("**Чего это НЕ значит.**");
  push();
  push("- Это не покрытие выполнения: импорт ничего не говорит о том, что ветки модуля проверены.");
  push("- «Нет теста» ≠ «нет проверки»: модуль может проверяться косвенно, через интеграционный");
  push("  тест соседа, который импортирует `src/index.js` и дергает API.");
  push("- Транзитивные зависимости `src` → `src` не считаются: иначе один `import \"../src/index.js\"`");
  push("  в интеграционном тесте «покрыл» бы весь сервер. Учитываются только прямые ссылки из теста");
  push("  и из его локальных хелперов (`test/helpers/*`).");
  push("- Поэтому весь `src/routes/` попадает в «без тестов»: маршруты почти все регистрируются");
  push("  через `buildApp()` в `src/index.ts`, и тест, поднимающий приложение, проверяет их");
  push("  интеграционно, но ссылки на файл маршрута не имеет. Для роутов читать эту таблицу надо как");
  push("  «нет своего unit-теста», а не «не проверяется вообще».");
  push("- Лежащие рядом с кодом `src/**/*.test.ts` (14 файлов) тоже считаются тестами, иначе модуль");
  push("  с тестом рядом с собой выглядел бы непроверенным.");
  push("- Type-only импорты (`import type …`) считаются наравне с обычными: модуль завязан на эти типы,");
  push("  но проверок логики такой импорт сам по себе не даёт.");
  push();
  push("## Сводка");
  push();
  push("```");
  for (const line of summary) push(line);
  push("```");
  push();
  push(
    `Доля модулей без единой статической ссылки из тестов — **${pct(untested.length, srcIndex.length)}%** ` +
      `(${untested.length} из ${srcIndex.length}), это ${untestedLines} строк из ${totalLines}.`,
  );
  push();

  push("## Chat-область: `src/**/chat*.ts` + `src/lib/chatV1/*.ts`");
  push();
  push(`Модулей: ${chatModules.length}, без тестов: ${chatUntested.length} (${chatUntestedLines} строк).`);
  if (chatModules.some((m) => m.tests.length > 0 && m.tests.every((t) => t.startsWith("src/")))) {
    push("`≈` — тесты лежат только рядом с кодом в `src/`, в `test/` ссылок нет.");
  } else {
    push("У всех проверенных chat-модулей тест лежит в `test/`; `—` в колонке «тестов» — статических ссылок нет.");
  }
  push();
  push("| файл | строк | тестов |");
  push("| --- | ---: | ---: |");
  for (const m of chatModules) {
    const tests = m.tests.length === 0 ? "—" : String(m.tests.length);
    const mark = m.tests.length > 0 && m.tests.every((t) => t.startsWith("src/")) ? "≈" : "";
    push(`| \`${m.file}\` | ${m.lines} | ${tests}${mark} |`);
  }
  push();

  // бюджет строк: всё, что ниже, должно влезть в MAX_REPORT_LINES
  const rest = [];
  const rpush = (line = "") => rest.push(line);

  rpush("## Модули `src/` без тестов");
  rpush();
  rpush(`Всего ${untested.length} модулей (${untestedLines} строк), по папкам — от тяжёлых к лёгким.`);
  rpush("В скобках — строк в файле. `src/routes/` целиком здесь по построению (см. оговорку выше).");
  rpush();

  const groups = groupByDir(untested);
  const budget = MAX_REPORT_LINES - out.length - 6;
  let used = 0;
  let clipped = 0;
  for (const [dir, mods] of groups) {
    if (used >= budget) {
      clipped += 1;
      continue;
    }
    const items = mods
      .map((m) => `\`${m.file.slice(dir.length + 1)}\` (${m.lines})`)
      .join(" · ");
    rpush(`**${dir}/** — ${mods.length} шт., ${mods.reduce((s, m) => s + m.lines, 0)} строк`);
    rpush(`: ${items}`);
    rpush();
    used += 2;
  }
  if (clipped > 0) {
    rpush(`… ещё ${clipped} папок не влезли в лимит ${MAX_REPORT_LINES} строк отчёта — см. stdout прогона.`);
    rpush();
  }

  rpush("## Тестовые файлы без импортов из `src/`");
  rpush();
  if (testsWithoutSrc.length === 0) {
    rpush("Нет: каждый тестовый файл импортирует хотя бы один модуль `src/`.");
  } else {
    rpush("Ни прямой ссылки на `src`, ни через хелпер. По содержимому это не мусор: такие тесты проверяют");
    rpush("`scripts/` без участия сервера, внешние пакеты или поведение через `child_process` во временных");
    rpush("каталогах. Список — чтобы было видно, что связь с `src` не статическая.");
    rpush();
    for (const t of testsWithoutSrc) rpush(`- \`${rel(t)}\` (${lines(t)} строк)`);
  }
  rpush();
  rpush("## Нашлось попутно");
  rpush();
  rpush(`Разбор импортов не нашёл файла для ${unresolved.length} относительных ссылок, и две из них —`);
  rpush("настоящие ошибки в тестах (не правились: задача была только про отчёт):");
  rpush();
  rpush("- `test/nativeToolSchemas.test.ts:45` тянет `pi-ai` по вложенному пути внутри");
  rpush("  `pi-coding-agent/node_modules/` — такого файла нет, пакет поднят в корень `node_modules`.");
  rpush("  Это не type-only, а живой `await import()`: тест упадёт на `ERR_MODULE_NOT_FOUND`.");
  rpush("- `test/runtime/thinkingLevel.test.ts:135` — тот же промах на уровень пути в");
  rpush("  `typeof import(\"../src/routes/agent-service.js\")` (тип, в рантайме стирается, на прогон не влияет).");
  rpush("- `test/reviewHistoryReplay.test.ts:165` — ложное срабатывание: путь лежит в шаблонной строке");
  rpush("  кода фикстуры, а не в импорте.");
  rpush();
  rpush("## Опорные оговорки");
  rpush();
  rpush("- `node scripts/audit/test-map.mjs --stdout` — только сводка, файл не трогается.");
  rpush("- Полный обратный индекс (`модуль → все его тесты`) в отчёт не влезает: он считается на");
  rpush("  прогоне и печатается только сводкой. Перегенерация — та же команда без флагов.");
  if (coLocatedOnly.length > 0) {
    rpush(
      `- Только тестом рядом с кодом (в \`test/\` ссылок нет) покрыто ${coLocatedOnly.length} модулей: ` +
        coLocatedOnly.map((m) => `\`${m.file}\``).join(", "),
    );
  }
  // Импорты без файла уже разобраны в «Нашлось попутно» — сюда не дублируем.

  out.push(...rest);
  return out;
}

// ── main ─────────────────────────────────────────────────────────────────────

const report = buildReport();
if (report.length > MAX_REPORT_LINES) {
  console.error(`Отчёт ${report.length} строк — больше лимита ${MAX_REPORT_LINES}. Режь вывод.`);
  process.exitCode = 1;
}

console.log("");
console.log("test-map: статическая карта тестов сервера");
console.log("─".repeat(60));
for (const line of summary) console.log("  " + line);
console.log("");
console.log(`  top-10 крупных chat-модулей без тестов:`);
for (const m of chatUntested.slice(0, 10)) console.log(`    ${String(m.lines).padStart(5)} стр · ${m.file}`);
if (unresolved.length > 0) {
  console.log("");
  console.log(`  не разобрано импортов (${unresolved.length}):`);
  for (const u of unresolved.slice(0, 10)) console.log(`    ${u.from} → ${u.spec}`);
}
console.log("");

if (process.argv.includes("--stdout")) {
  console.log("  (--stdout: отчёт не записан)");
} else {
  fs.mkdirSync(path.dirname(DOC), { recursive: true });
  fs.writeFileSync(DOC, report.join("\n") + "\n", "utf8");
  console.log(`  отчёт: ${rel(DOC)} (${report.length} строк)`);
  console.log("");
}
