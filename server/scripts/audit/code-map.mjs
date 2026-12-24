#!/usr/bin/env node
/**
 * Карта серверного кода: что кем вызывается и какой кусок можно вырезать чисто.
 *
 * Зачем: inventory.py уже отвечает на вопрос «кто вообще не используется»
 * (knip: мёртвые файлы и экспорты, «живёт только на тесте», клоны). Этого
 * мало, когда из живого сервера надо вырезать кусок: нужно знать, где граница
 * (какие символы реально приходят снаружи), кто зовёт функцию по имени, какие
 * функции ничем не привязаны к базе/файлам/окружению — то есть режутся без
 * последствий, — и где импорты идут кольцами.
 *
 * Скрипт только читает `src/**\/*.ts` и пишет отчёт; ничего не меняет и
 * не запускает тесты. Разбор — parse-only через уже установленный
 * `typescript` (ts.createSourceFile), без проверки типов и без новых
 * npm-зависимостей: полный прогон по 569 файлам укладывается в секунды.
 *
 * Пять разделов отчёта:
 *
 * 1. Достижимость на уровне символов — обход графа импортов от входов
 *    (`src/index.ts` + файлы, чью `register*Routes` зовут из достижимого
 *    кода), для каждого файла: какие экспорты правда берут снаружи, какие
 *    используются только у себя (можно снять `export`), какие не берут вовсе.
 * 2. Граф вызовов по именам — fan-in каждой функции/метода и в каких файлах.
 * 3. Швы — функции с вызовами и без `db.` / `fs.` / `process.env` /
 *    глобального состояния (чистые) и, отдельно, «прибитые» с этими
 *    признаками и их списком. Сверх задания считаем ещё `child_process`:
 *    иначе «чистой» выглядит обёртка, которая просто запускает процесс.
 *    Сеть и таймеры не считаются, вызов вглубь не виден — это сказано в отчёте.
 * 4. Циклы импортов — компоненты сильной связности графа статических
 *    импортов (динамический `import()` в циклы не входит: он разрывает).
 * 5. Матрица «область ↔ область» — сколько импортов идёт из
 *    `src/runtime/chat*.ts` и `src/lib/chat*.ts` в остальной `src` и обратно.
 *
 * Чего скрипт НЕ доказывает (важнее любого числа в отчёте):
 *
 * - Он не доказывает, что костыль, ветку или функцию «больше не нужно».
 *   Отсутствие импорта — не отсутствие причины: имя может приходить строкой
 *   (`taskflow_*`, JSON-схемы, реестры инструментов, `eval`, тесты, миграции),
 *   вызываться через `import()` по переменной или ссылаться извне репозитория.
 *   Отчёт говорит «здесь нет видимой ссылки», а не «здесь не нужен код».
 * - Граф вызовов чисто именной: `run`, `get`, `start` встречаются в десятках
 *   модулей, и fan-in такого имени — сумма по всем одноимённым функциям.
 *   Поэтому в отчёте рядом стоит число объявлений с этим именем.
 * - «Прибитость» — поиск признаков в теле, а не доказательство побочного
 *   эффекта: `db.` есть, а сетевой вызов через клиента есть и без этих слов.
 *   И наоборот: тело без `db.` может менять объект, пришедший аргументом.
 *   Вложенная функция внутри тела засчитывается внешней (её тело тоже внутри).
 * - Достижимость от `src/index.ts` не видит входов извне: тестовый прогон,
 *   отдельные скрипты, `tsx scripts/...`, миграции, запуск по HTTP ещё до
 *   регистрации маршрута. Мёртвое по этой карте может быть живым там.
 * - Матрица считает импорты, а не смысл: чат может звать чужое через шину
 *   событий, а не импортом, и это не покажется.
 *
 * Запуск (рабочий каталог — `server/`):
 *     node scripts/audit/code-map.mjs
 *
 * Выход: `docs/2026-12-01-code-map.json` (полные данные), сводка чисел в
 * stdout и `docs/2026-12-01-code-map.md` (не больше 250 строк, разделы 1–5).
 * Отчёты кладутся в `docs/` корня репозитория — рядом с отчётом inventory.py.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, "..", ".."); // .../server
const ROOT = path.resolve(SERVER, ".."); // корень репозитория
const SRC = path.join(SERVER, "src");
const DOCS = path.join(ROOT, "docs");
const MD_NAME = "2026-12-01-code-map.md";
const JSON_NAME = "2026-12-01-code-map.json";

const T0 = Date.now();

// Имена, которые в этом дереве зовут почти всегда у чужих объектов: массив,
// Map/Set, строка, ответ Fastify, клиент HTTP. Вызов `x.push(...)` без проверки
// типов не отличить от вызова объявленной функции `push`, поэтому такие
// вызовы в граф не идут: иначе первые строки fan-in — `push`, `has`, `get`,
// и таблица ничего не говорит о нашем коде. Плата: своё `client.send()` тоже
// не посчитается. В отчёте это сказано прямо.
const BUILTIN_METHODS = new Set([
  "push", "pop", "shift", "unshift", "splice", "slice", "concat", "join", "split",
  "map", "filter", "reduce", "reduceRight", "forEach", "some", "every", "flat", "flatMap",
  "find", "findIndex", "findLast", "includes", "indexOf", "lastIndexOf", "sort", "reverse", "fill",
  "trim", "trimStart", "trimEnd", "replace", "replaceAll", "match", "matchAll", "search", "padStart",
  "padEnd", "repeat", "normalize", "toLowerCase", "toUpperCase", "toString", "valueOf", "charAt",
  "charCodeAt", "codePointAt", "localeCompare", "startsWith", "endsWith", "substring", "substr",
  "has", "add", "delete", "clear", "keys", "values", "entries", "next", "then", "catch", "finally",
  "test", "exec", "parse", "stringify", "log", "warn", "error", "debug", "info", "send", "status",
  "json", "type", "header", "redirect", "listen", "close", "end", "write", "pipe", "on", "once",
  "emit", "off", "removeListener", "setHeader", "getHeader", "apply", "bind", "call", "now",
  // База и statement из better-sqlite3: `db.prepare(...)`, `stmt.get(...)` — самые
  // частые «вызовы» имён prepare/get/run/all в этом дереве, и наших функций они
  // не касаются. Своего`.prepare()` у нас нет: вызовы с такими именами идут
  // только с получателем из списка ниже.
  "prepare", "pluck", "pragma", "iterate", "raw", "all",
]);

// Получатели, которые точно не наши объекты: у них имя метода ничего не говорит
// о наших функциях. Проверяется только когда получатель — простое имя.
const FOREIGN_RECEIVERS = new Set([
  "db", "stmt", "statement", "sqlite", "redis", "cache", "pool", "client",
  "res", "reply", "req", "request", "response", "app", "server", "socket", "ws",
  "console", "JSON", "Object", "Array", "Promise", "Date", "Math", "Number", "String",
  "Buffer", "process", "globalThis", "fs", "fsp", "path", "crypto", "os",
  "axios", "fetch", "api", "http", "https", "axiosInstance",
]);

// ---------------------------------------------------------------- файлы и пути

function listTs(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && e.name.endsWith(".ts")) {
        // .d.ts — объявления без тел, в карту кода не идут.
        if (!e.name.endsWith(".d.ts")) out.push(full);
      }
    }
  }
  return out.sort();
}

const rel = (abs) => path.relative(SERVER, abs).split(path.sep).join("/");
const relSrc = (abs) => path.relative(SRC, abs).split(path.sep).join("/");

const isTestFile = (r) => r.endsWith(".test.ts") || r.endsWith(".spec.ts");

// ---------------------------------------------------------------- разбор файла

/**
 * Один проход по AST: импорты, экспорты, объявления функций, вызовы, ссылки.
 * Ничего не типизируем — только форма.
 */
function parseModule(file) {
  const text = fs.readFileSync(file, "utf8");
  // setParentNodes = true: без родительских ссылок не отличить ссылку от объявления,
  // а type-check для этого не нужен.
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lineOf = (pos) => {
    const lc = sf.getLineAndCharacterOfPosition(pos);
    return lc.line + 1;
  };

  const mod = {
    file,
    rel: rel(file),
    srcRel: relSrc(file),
    text,
    lines: sf.getLineAndCharacterOfPosition(text.length).line + 1,
    bytes: Buffer.byteLength(text),
    parseErrors: (sf.parseDiagnostics || []).length,
    imports: [], // статические: {spec, from, names:[{imported, local, typeOnly}], defaultLocal, nsLocal, typeOnly, line}
    dynamicImports: [], // {spec, from, names:[...], line}
    requires: [], // {spec, from, line}
    exports: [], // {name, kind, typeOnly, line, start, end, reexportFrom, local, star}
    functions: [], // {name, kind, className, line, start, end}
    callSites: [], // {name, method, line}
    refCounts: new Map(), // имя → сколько раз использовано (без объявлений и ключей)
    nsAccess: new Set(), // имена, к которым обращались как NS.foo (для import * as)
    nsNames: new Set(), // локальные имена namespace-импортов
    moduleLetVar: new Set(), // изменяемые переменные на уровне модуля
    fsNames: new Set(), // локальные имена функций из fs
    procNames: new Set(), // локальные имена из child_process: запуск процессов прибивает так же, как диск
    envDerived: new Set(), // имена, полученные из process.env
    parseMs: 0,
  };
  const pt0 = Date.now();

  // --- импорты/экспорты
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      const clause = st.importClause;
      const names = [];
      let defaultLocal = null;
      let nsLocal = null;
      if (clause) {
        defaultLocal = clause.name ? clause.name.text : null;
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) nsLocal = nb.name.text;
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            names.push({
              imported: (el.propertyName || el.name).text,
              local: el.name.text,
              typeOnly: Boolean(el.isTypeOnly || clause.isTypeOnly),
            });
          }
        }
      }
      mod.imports.push({
        spec,
        from: st.moduleSpecifier.getStart(sf),
        names,
        defaultLocal,
        nsLocal,
        typeOnly: Boolean(clause && clause.isTypeOnly),
        line: lineOf(st.getStart(sf)),
        all: st,
      });
      if (nsLocal) mod.nsNames.add(nsLocal);
      continue;
    }

    // import x = require("...")
    if (ts.isImportEqualsDeclaration(st)) {
      const ref = st.moduleReference;
      if (ts.isExternalModuleReference(ref) && ref.expression && ts.isStringLiteral(ref.expression)) {
        mod.requires.push({ spec: ref.expression.text, from: st.getStart(sf), line: lineOf(st.getStart(sf)) });
      }
      continue;
    }

    if (ts.isExportAssignment(st)) {
      mod.exports.push({
        name: "default",
        kind: "default-assignment",
        typeOnly: false,
        line: lineOf(st.getStart(sf)),
        start: st.getStart(sf),
        end: st.getEnd(),
      });
      continue;
    }

    if (ts.isExportDeclaration(st)) {
      const fromSpec = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      const typeOnly = Boolean(st.isTypeOnly);
      if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          mod.exports.push({
            name: el.name.text,
            local: (el.propertyName || el.name).text,
            kind: fromSpec ? "reexport" : "reexport-local",
            typeOnly: typeOnly || el.isTypeOnly,
            reexportFrom: fromSpec,
            line: lineOf(el.getStart(sf)),
            start: el.getStart(sf),
            end: el.getEnd(),
          });
        }
      } else {
        // export * from "./x.js"
        mod.exports.push({
          name: "*",
          kind: "reexport-star",
          typeOnly,
          reexportFrom: fromSpec,
          line: lineOf(st.getStart(sf)),
          start: st.getStart(sf),
          end: st.getEnd(),
        });
      }
      continue;
    }

    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    const isExport = Boolean(mods && mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    const isDefault = Boolean(mods && mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));

    if (ts.isFunctionDeclaration(st)) {
      const name = st.name ? st.name.text : isDefault ? "default" : null;
      if (name && st.body) {
        mod.functions.push({
          name,
          kind: "function",
          className: null,
          line: lineOf(st.getStart(sf)),
          start: st.getStart(sf),
          end: st.getEnd(),
          node: st,
        });
      }
      if (isExport && name) {
        mod.exports.push({
          name: isDefault ? "default" : name,
          kind: "function",
          typeOnly: false,
          line: lineOf(st.getStart(sf)),
          start: st.getStart(sf),
          end: st.getEnd(),
        });
      }
      continue;
    }

    if (ts.isClassDeclaration(st)) {
      const name = st.name ? st.name.text : isDefault ? "default" : null;
      // методы класса — отдельные функции для графа вызовов
      for (const m of st.members) {
        if ((ts.isMethodDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m)) && m.body) {
          const mname = m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? m.name.text : null;
          if (mname) {
            mod.functions.push({
              name: mname,
              kind: ts.isMethodDeclaration(m) ? "method" : "accessor",
              className: name,
              line: lineOf(m.getStart(sf)),
              start: m.getStart(sf),
              end: m.getEnd(),
              node: m,
            });
          }
        }
      }
      if (isExport && name) {
        mod.exports.push({
          name: isDefault ? "default" : name,
          kind: "class",
          typeOnly: false,
          line: lineOf(st.getStart(sf)),
          start: st.getStart(sf),
          end: st.getEnd(),
        });
      }
      continue;
    }

    if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) {
      const kind = ts.isInterfaceDeclaration(st) ? "interface" : ts.isTypeAliasDeclaration(st) ? "type" : "enum";
      const typeOnly = kind !== "enum";
      if (isExport) {
        mod.exports.push({
          name: st.name.text,
          kind,
          typeOnly,
          line: lineOf(st.getStart(sf)),
          start: st.getStart(sf),
          end: st.getEnd(),
        });
      }
      continue;
    }

    if (ts.isVariableStatement(st)) {
      // объявления на уровне модуля: для «глобального состояния» нужны let/var
      const flags = st.declarationList.flags;
      const isMutable = (flags & ts.NodeFlags.Let) !== 0 || (flags & ts.NodeFlags.Var) !== 0;
      for (const d of st.declarationList.declarations) {
        const bound = bindingNames(d.name);
        if (isMutable) for (const n of bound) mod.moduleLetVar.add(n);
        // функции, объявленные как const fn = () => {} / function () {}
        const isFnInit = d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer));
        if (isFnInit) {
          for (const n of bound) {
            mod.functions.push({
              name: n,
              kind: "arrow",
              className: null,
              line: lineOf(d.getStart(sf)),
              start: d.getStart(sf),
              end: d.getEnd(),
              node: d.initializer,
            });
          }
        }
        if (isExport) {
          for (const n of bound) {
            mod.exports.push({
              name: n,
              kind: "const",
              typeOnly: false,
              line: lineOf(d.getStart(sf)),
              start: d.getStart(sf),
              end: d.getEnd(),
            });
          }
        }
      }
      continue;
    }
  }

  // --- одна прогулка по всему дереву: вызовы, ссылки, динамические импорты
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let name = null;
      let method = false;
      let receiver = null;
      if (ts.isIdentifier(callee)) name = callee.text;
      else if (ts.isPropertyAccessExpression(callee)) {
        name = callee.name.text;
        method = true;
        if (ts.isIdentifier(callee.expression)) receiver = callee.expression.text;
      }
      // Своё имя, но зовут как метод чужого объекта (`.push`, `.has`): без типов
      // это не доказать, а в fan-in такие вызовы только шумят.
      const foreign = method && (BUILTIN_METHODS.has(name) || (receiver && FOREIGN_RECEIVERS.has(receiver)));
      if (name && !foreign) {
        mod.callSites.push({ name, method, receiver, line: lineOf(node.getStart(sf)), at: node.getStart(sf) });
      }

      // динамический import("./x.js") и require("./x.js")
      const arg0 = node.arguments && node.arguments[0];
      const isDynImport =
        callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "import");
      if ((isDynImport || (name === "require" && ts.isIdentifier(callee))) && arg0 && ts.isStringLiteral(arg0)) {
        const entry = { spec: arg0.text, from: node.getStart(sf), line: lineOf(node.getStart(sf)), names: [] };
        // const { a, b } = await import("./x.js")
        let p = node.parent;
        while (p && (ts.isAwaitExpression(p) || ts.isParenthesizedExpression(p))) p = p.parent;
        if (p && ts.isVariableDeclaration(p) && ts.isObjectBindingPattern(p.name)) {
          for (const el of p.name.elements) {
            if (el.name && ts.isIdentifier(el.name)) entry.names.push(el.name.text);
          }
        }
        if (isDynImport) mod.dynamicImports.push(entry);
        else mod.requires.push(entry);
      }
    }

    // NS.foo — использование экспорта через namespace-импорт
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      if (mod.nsNames.has(node.expression.text) && ts.isIdentifier(node.name)) {
        mod.nsAccess.add(node.name.text);
      }
      if (node.expression.text === "fs" || node.expression.text === "fsp") {
        // fs/promises тоже прибивает к диску
        mod.refCounts.set("__fs_import_used", (mod.refCounts.get("__fs_import_used") || 0) + 1);
      }
    }

    if (ts.isIdentifier(node) && isReferenceUse(node)) {
      mod.refCounts.set(node.text, (mod.refCounts.get(node.text) || 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);

  // --- имена из fs и имена, пришедшие из process.env
  for (const imp of mod.imports) {
    if (imp.spec === "node:fs" || imp.spec === "fs" || imp.spec === "node:fs/promises" || imp.spec === "fs/promises") {
      for (const n of imp.names) mod.fsNames.add(n.local);
      if (imp.defaultLocal) mod.fsNames.add(imp.defaultLocal);
    }
    if (imp.spec === "node:child_process" || imp.spec === "child_process") {
      for (const n of imp.names) mod.procNames.add(n.local);
    }
  }
  const envRx = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*process\.env/g;
  let m;
  while ((m = envRx.exec(text))) {
    for (const part of m[1].split(",")) {
      const name = part.split(":")[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) mod.envDerived.add(name);
    }
  }
  const envRx2 = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*process\.env\b/g;
  while ((m = envRx2.exec(text))) mod.envDerived.add(m[1]);

  mod.parseMs = Date.now() - pt0;
  return mod;
}

function bindingNames(nameNode) {
  if (ts.isIdentifier(nameNode)) return [nameNode.text];
  const out = [];
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) out.push(...bindingNames(el.name));
    }
  }
  return out;
}

/** Идентификатор — это ссылка на значение, а не объявление, не ключ и не имя свойства. */
function isReferenceUse(node) {
  const p = node.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return false; // obj.name
  if (ts.isQualifiedName(p) && p.right === node) return false; // A.B в типе
  if (ts.isPropertyAssignment(p) && p.name === node) return false; // {key: 1}
  if (ts.isMethodDeclaration(p) && p.name === node) return false;
  if (ts.isPropertyDeclaration(p) && p.name === node) return false;
  if (ts.isEnumMember(p) && p.name === node) return false;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isNamespaceImport(p)) return false;
  if (ts.isImportClause(p) && p.name === node) return false;
  // имена объявлений
  if (
    (ts.isFunctionDeclaration(p) ||
      ts.isClassDeclaration(p) ||
      ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isTypeAliasDeclaration(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isTypeParameterDeclaration(p)) &&
    p.name === node
  ) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------- разрешение путей

const allFiles = listTs(SRC);
const fileSet = new Set(allFiles);
const mods = [];
let parseSum = 0;
for (const f of allFiles) {
  const m = parseModule(f);
  parseSum += m.parseMs;
  mods.push(m);
}
const byFile = new Map(mods.map((m) => [m.file, m]));

const CACHE = new Map();
function resolveSpec(fromFile, spec) {
  const key = fromFile + "\u0000" + spec;
  if (CACHE.has(key)) return CACHE.get(key);
  let out = null;
  if (spec.startsWith(".")) {
    const base = path.resolve(path.dirname(fromFile), spec);
    const cands = [];
    if (spec.endsWith(".js")) cands.push(base.slice(0, -3) + ".ts");
    else if (spec.endsWith(".ts")) cands.push(base);
    else if (spec.endsWith(".json")) cands.push(base); // JSON — не наш узел
    else cands.push(base + ".ts", path.join(base, "index.ts"));
    for (const c of cands) {
      if (fileSet.has(c)) {
        out = c;
        break;
      }
    }
  }
  CACHE.set(key, out);
  return out;
}

// ---------------------------------------------------------------- граф модулей

const edges = []; // {from, to, spec, names, defaultLocal, nsLocal, typeOnly, dynamic, line}
let unresolvedInternal = 0;
for (const m of mods) {
  for (const imp of m.imports) {
    const to = resolveSpec(m.file, imp.spec);
    if (!to) {
      // `./x.json` — не узел карты: это данные, их читают во время работы.
      if (imp.spec.startsWith(".") && !imp.spec.endsWith(".json")) unresolvedInternal += 1;
      continue;
    }
    edges.push({
      from: m.file,
      to,
      spec: imp.spec,
      names: imp.names,
      defaultLocal: imp.defaultLocal,
      nsLocal: imp.nsLocal,
      typeOnly: imp.typeOnly,
      dynamic: false,
      line: imp.line,
    });
  }
  const dynAll = [
    ...m.dynamicImports.map((d) => ({ ...d, dynamic: true, names: d.names.map((n) => ({ imported: n, local: n })) })),
    ...m.requires.map((d) => ({ ...d, dynamic: true, names: (d.names || []).map((n) => ({ imported: n, local: n })) })),
  ];
  for (const d of dynAll) {
    const to = resolveSpec(m.file, d.spec);
    if (!to) continue;
    edges.push({
      from: m.file,
      to,
      spec: d.spec,
      names: d.names,
      defaultLocal: null,
      nsLocal: null,
      typeOnly: false,
      dynamic: true,
      line: d.line,
    });
  }
}

const adjacency = new Map(mods.map((m) => [m.file, []]));
for (const e of edges) {
  if (!e.dynamic) adjacency.get(e.from).push(e.to);
}
const adjacencyAll = new Map(mods.map((m) => [m.file, []]));
for (const e of edges) adjacencyAll.get(e.from).push(e.to);

// ---------------------------------------------------------------- входы и достижимость

const ENTRY = path.join(SRC, "index.ts");

function bfs(rootList, graph) {
  const seen = new Set(rootList);
  const queue = [...rootList];
  while (queue.length) {
    const cur = queue.shift();
    for (const next of graph.get(cur) || []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

const reachFromIndex = bfs([ENTRY], adjacencyAll);

// Второй круг входов: файл маршрутов, чью register*Routes зовут из достижимого
// кода (на случай, если регистрация идёт не из index.ts, а из общего реестра).
const routeRoots = [];
for (const m of mods) {
  if (!m.srcRel.startsWith("routes/")) continue;
  if (reachFromIndex.has(m.file)) continue;
  const regs = m.exports.filter((e) => e.kind === "function" && /^register.*Routes?$/.test(e.name)).map((e) => e.name);
  if (!regs.length) continue;
  let called = false;
  for (const other of mods) {
    if (!reachFromIndex.has(other.file)) continue;
    for (const cs of other.callSites) if (regs.includes(cs.name)) called = true;
  }
  if (called) routeRoots.push(m.file);
}

const roots = [ENTRY, ...routeRoots];
const reachable = bfs(roots, adjacencyAll);
// тесты — не корни продакшена, но и не мёртвый код: считаем отдельно
const reachableNonTest = new Set([...reachable].filter((f) => !isTestFile(f)));

// ---------------------------------------------------------------- экспорты: кто берёт снаружи

// usage: "file\u0000name" → Set(файлов, которые это имя используют)
const usage = new Map();
const usageTest = new Map();
function addUsage(map, file, name, consumer) {
  const key = file + "\u0000" + name;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(consumer);
}

for (const e of edges) {
  if (e.from === e.to) continue;
  const target = byFile.get(e.to);
  if (!target) continue;
  const test = isTestFile(e.from);
  const map = test ? usageTest : usage;
  for (const n of e.names) addUsage(map, e.to, n.imported, e.from);
  if (e.nsLocal) {
    // import * as NS → NS.foo в потребителе
    const consumer = byFile.get(e.from);
    if (consumer) for (const nm of consumer.nsAccess) addUsage(map, e.to, nm, e.from);
  }
  if (e.defaultLocal) addUsage(map, e.to, "default", e.from);
}

// Протяжка через бочки: B реэкспортирует из A, B берут снаружи → A тоже берут.
const reexportEdges = []; // {from: barrel, to: source, name | "*"}
for (const m of mods) {
  for (const ex of m.exports) {
    if (ex.kind === "reexport" && ex.reexportFrom) {
      const to = resolveSpec(m.file, ex.reexportFrom);
      if (to) reexportEdges.push({ from: m.file, to, name: ex.name, local: ex.local });
    } else if (ex.kind === "reexport-star" && ex.reexportFrom) {
      const to = resolveSpec(m.file, ex.reexportFrom);
      if (to) reexportEdges.push({ from: m.file, to, name: "*" });
    }
  }
}
for (let round = 0; round < 6; round += 1) {
  let changed = false;
  for (const re of reexportEdges) {
    const src = byFile.get(re.to);
    if (!src) continue;
    const names = re.name === "*" ? src.exports.map((e) => e.name).filter((n) => n !== "*") : [re.name];
    for (const n of names) {
      const through = usage.get(re.from + "\u0000" + n);
      if (!through) continue;
      for (const consumer of through) {
        if (consumer === re.from) continue;
        const before = usage.get(re.to + "\u0000" + n);
        const had = before && before.has(consumer);
        if (!had) {
          addUsage(usage, re.to, n, consumer);
          changed = true;
        }
      }
    }
  }
  if (!changed) break;
}

// Для каждого экспорта: сколько раз снаружи, сколько внутри себя.
const symbolRows = [];
for (const m of mods) {
  if (!m.exports.length) continue;
  for (const ex of m.exports) {
    if (ex.name === "*") continue;
    const users = usage.get(m.file + "\u0000" + ex.name);
    const testUsers = usageTest.get(m.file + "\u0000" + ex.name);
    const external = users ? [...users].filter((u) => u !== m.file) : [];
    const externalProd = external.filter((u) => !isTestFile(u));
    const refs = m.refCounts.get(ex.name) || 0;
    // Берут снаружи — но важно, откуда: из достижимого кода или из файла,
    // который сам недостижим. Второе — тоже мёртвая ветка, только на шаг глубже.
    const reachConsumers = externalProd.filter((u) => reachableNonTest.has(u));
    let status;
    if (!reachableNonTest.has(m.file)) status = "unreachable-file";
    else if (reachConsumers.length) status = "used";
    else if (externalProd.length) status = "used-by-unreachable";
    else if (external.length) status = "test-only";
    else if (refs > 0) status = "internal-only";
    else status = "unused";
    symbolRows.push({
      file: m.rel,
      srcRel: m.srcRel,
      name: ex.name,
      kind: ex.kind,
      typeOnly: Boolean(ex.typeOnly),
      line: ex.line,
      usedFrom: externalProd.map(rel),
      usedFromReachable: reachConsumers.map(rel),
      testUsers: external.map(rel),
      refsInsideFile: refs,
      status,
    });
  }
}

const statusCount = symbolRows.reduce((acc, r) => {
  acc[r.status] = (acc[r.status] || 0) + 1;
  return acc;
}, {});

// ---------------------------------------------------------------- граф вызовов

const callSitesAll = [];
for (const m of mods) {
  for (const cs of m.callSites) callSitesAll.push({ ...cs, file: m.file });
}
const callSitesByName = new Map();
for (const cs of callSitesAll) {
  if (!callSitesByName.has(cs.name)) callSitesByName.set(cs.name, []);
  callSitesByName.get(cs.name).push(cs);
}
const declsByName = new Map();
for (const m of mods) {
  for (const fn of m.functions) {
    if (!declsByName.has(fn.name)) declsByName.set(fn.name, []);
    declsByName.get(fn.name).push({ file: m.file, rel: m.rel, ...fn });
  }
}

// Признаки прибитости ищутся в теле конкретной функции (обход её диапазона).
function markersOf(mod, fn) {
  const markers = new Map(); // текст → сколько раз
  const node = fn.node;
  if (!node) return { markers: [] };
  const body =
    ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)
      ? node.body
      : node;
  if (!body) return { markers: [] };
  const add = (t) => markers.set(t, (markers.get(t) || 0) + 1);
  const walk = (n) => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
      const root = n.expression.text;
      if (root === "db") add("db.");
      else if (root === "fs" || root === "fsp") add("fs.");
      else if (root === "process" && ts.isIdentifier(n.name) && n.name.text === "env") add("process.env");
    }
    if (ts.isIdentifier(n) && isReferenceUse(n)) {
      if (n.text === "globalThis") add("globalThis");
      if (mod.fsNames.has(n.text)) add("fs (импорт)");
      if (mod.procNames.has(n.text)) add("child_process");
      if (mod.moduleLetVar.has(n.text)) add(`модульное состояние: ${n.text}`);
      if (mod.envDerived.has(n.text)) add(`process.env (переменная ${n.text})`);
    }
    ts.forEachChild(n, walk);
  };
  walk(body);
  return { markers: [...markers.entries()].map(([m, c]) => ({ marker: m, count: c })) };
}

const functions = [];
for (const m of mods) {
  for (const fn of m.functions) {
    const sites = callSitesByName.get(fn.name) || [];
    const outside = sites.filter((cs) => !(cs.file === m.file && cs.at >= fn.start && cs.at <= fn.end));
    // Два разных числа, и это важно: `name(...)` — почти наверняка наша функция;
    // `obj.name(...)` — с тем же успехом чужой метод (`.get(` в дереве 1 900 раз
    // при 16 прямых `get(`), поэтому в основной fan-in оно не идёт.
    const direct = outside.filter((cs) => !cs.method);
    const viaMethod = outside.filter((cs) => cs.method);
    const files = [...new Set(outside.map((cs) => cs.file))];
    const { markers } = markersOf(m, fn);
    functions.push({
      file: m.rel,
      srcRel: m.srcRel,
      name: fn.name,
      kind: fn.kind,
      className: fn.className,
      line: fn.line,
      fanIn: direct.length,
      methodCalls: viaMethod.length,
      fanInFiles: files.map(rel),
      sameNameDecls: (declsByName.get(fn.name) || []).length,
      markers,
      clean: markers.length === 0,
      called: outside.length > 0,
    });
  }
}

const fnByName = new Map();
for (const f of functions) {
  if (!fnByName.has(f.name)) fnByName.set(f.name, []);
  fnByName.get(f.name).push(f);
}

const fnIndex = new Map(functions.map((f, i) => [f, i]));
const cleanSeams = functions
  .filter((f) => f.clean && f.called)
  .sort((a, b) => b.fanIn - a.fanIn || b.methodCalls - a.methodCalls || a.name.localeCompare(b.name));
const pinned = functions.filter((f) => f.markers.length > 0).sort((a, b) => b.markers.length - a.markers.length);

// «Крупность» прибитого файла: сколько в нём прибитых функций и сколько строк.
const pinnedByFile = new Map();
for (const f of pinned) {
  if (!pinnedByFile.has(f.file)) pinnedByFile.set(f.file, { file: f.file, pinned: 0, lines: 0, clean: 0 });
  const rec = pinnedByFile.get(f.file);
  rec.pinned += 1;
}
for (const m of mods) {
  const rec = pinnedByFile.get(m.rel);
  if (rec) rec.lines = m.lines;
}
for (const f of cleanSeams) {
  if (pinnedByFile.has(f.file)) pinnedByFile.get(f.file).clean += 1;
}
const pinnedFilesTop = [...pinnedByFile.values()].sort((a, b) => b.pinned - a.pinned || b.lines - a.lines);

// ---------------------------------------------------------------- циклы импортов

function tarjan(nodes, graph) {
  let index = 0;
  const idx = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];
  const strongconnect = (v) => {
    idx.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) || []) {
      if (!idx.has(w)) {
        strongconnect(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), idx.get(w)));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      sccs.push(comp);
    }
  };
  for (const n of nodes) if (!idx.has(n)) strongconnect(n);
  return sccs;
}

// Кольцо из одних `import type` во время работы не существует: оно живёт только
// в типах и разрывается при сборке. Считаем отдельно, чтобы в разделе 4 было
// видно и строгое число, и число с типами.
const typeOnlyEdge = (e) =>
  e.typeOnly || Boolean(e.names && e.names.length && e.names.every((n) => n.typeOnly) && !e.defaultLocal && !e.nsLocal);
const adjacencyRuntime = new Map(mods.map((m) => [m.file, []]));
let typeOnlyEdges = 0;
for (const e of edges) {
  if (e.dynamic) continue;
  if (typeOnlyEdge(e)) {
    typeOnlyEdges += 1;
    continue;
  }
  adjacencyRuntime.get(e.from).push(e.to);
}
const sccsWithTypes = tarjan([...adjacencyRuntime.keys()], adjacencyRuntime).filter((c) => c.length > 1);
const cyclesWithTypes = tarjan([...adjacency.keys()], adjacency).filter((c) => c.length > 1);
const cycleEdges = new Map();
for (const e of edges) {
  if (e.dynamic || typeOnlyEdge(e)) continue;
  if (!cycleEdges.has(e.from)) cycleEdges.set(e.from, new Set());
  cycleEdges.get(e.from).add(e.to);
}
const cycles = sccsWithTypes
  .map((comp) => {
    const set = new Set(comp);
    const internal = [];
    for (const a of comp) {
      for (const b of cycleEdges.get(a) || []) {
        if (set.has(b)) internal.push([rel(a), rel(b)]);
      }
    }
    return { size: comp.length, files: comp.map(rel).sort(), edges: internal.length, sample: internal.slice(0, 12) };
  })
  .sort((a, b) => b.size - a.size || b.edges - a.edges);

// ---------------------------------------------------------------- матрица областей

const CHAT_RX = /^(runtime|lib)\/chat[^/]*\.ts$/;
function areaOf(srcRel) {
  if (CHAT_RX.test(srcRel)) return "chat";
  if (srcRel.startsWith("routes/")) return "routes";
  if (srcRel.startsWith("runtime/")) return "runtime";
  if (srcRel.startsWith("lib/")) return "lib";
  return "other";
}
const AREAS = ["chat", "routes", "runtime", "lib", "other"];
const areaMatrix = Object.fromEntries(AREAS.map((a) => [a, Object.fromEntries(AREAS.map((b) => [b, 0]))]));
const areaPairs = new Map();
let staticEdgeCount = 0;
for (const e of edges) {
  if (e.dynamic) continue;
  staticEdgeCount += 1;
  const from = byFile.get(e.from);
  const to = byFile.get(e.to);
  if (!from || !to) continue;
  const a = areaOf(from.srcRel);
  const b = areaOf(to.srcRel);
  areaMatrix[a][b] += 1;
  const key = a + "→" + b;
  areaPairs.set(key, (areaPairs.get(key) || 0) + 1);
}

const chatFiles = mods.filter((m) => CHAT_RX.test(m.srcRel)).map((m) => m.file);
const chatSet = new Set(chatFiles);
const chatOut = new Map(); // файл чата → сколько импортов наружу
const chatIn = new Map(); // файл вне чата → сколько импортов в чат
let chatEdgesOut = 0;
let chatEdgesIn = 0;
const chatOutTargets = new Map();
const chatInSources = new Map();
for (const e of edges) {
  if (e.dynamic) continue;
  const fromChat = chatSet.has(e.from);
  const toChat = chatSet.has(e.to);
  if (fromChat && !toChat) {
    chatEdgesOut += 1;
    chatOut.set(rel(e.from), (chatOut.get(rel(e.from)) || 0) + 1);
    chatOutTargets.set(rel(e.to), (chatOutTargets.get(rel(e.to)) || 0) + 1);
  } else if (!fromChat && toChat) {
    chatEdgesIn += 1;
    chatIn.set(rel(e.from), (chatIn.get(rel(e.from)) || 0) + 1);
    chatInSources.set(rel(e.from), (chatInSources.get(rel(e.from)) || 0) + 1);
  }
}

// ---------------------------------------------------------------- сборка JSON

const totalLines = mods.reduce((s, m) => s + m.lines, 0);

const unreachableFiles = mods
  .filter((m) => !reachable.has(m.file) && !isTestFile(m.file))
  .map((m) => ({ file: m.rel, lines: m.lines, exports: m.exports.length }))
  .sort((a, b) => b.lines - a.lines);

const data = {
  generatedBy: "server/scripts/audit/code-map.mjs",
  generatedAt: new Date().toISOString(),
  title: "Карта серверного кода",
  note:
    "Карта ссылок, а не доказательство ненужности. Отсутствие импорта не значит, что причину костыля убрали: " +
    "имена приходят строками, из тестов, из JSON-схем и извне репозитория. Граф вызовов — по именам, " +
    "одинаковые имена разных модулей складываются. Порог «прибито» — db. / fs. / process.env / глобальное состояние в теле.",
  stats: {
    files: mods.length,
    lines: totalLines,
    parseErrors: mods.reduce((s, m) => s + m.parseErrors, 0),
    unresolvedInternalImports: unresolvedInternal,
    staticEdges: staticEdgeCount,
    typeOnlyEdges,
    cyclesWithTypes: cyclesWithTypes.length,
    dynamicEdges: edges.filter((e) => e.dynamic).length,
    roots: roots.map(rel),
    reachableFiles: [...reachableNonTest].length,
    unreachableFiles: unreachableFiles.length,
    exports: symbolRows.length,
    exportsUsed: statusCount.used || 0,
    exportsInternalOnly: statusCount["internal-only"] || 0,
    exportsUsedByUnreachable: statusCount["used-by-unreachable"] || 0,
    exportsUnused: statusCount.unused || 0,
    exportsTestOnly: statusCount["test-only"] || 0,
    exportsInUnreachableFiles: statusCount["unreachable-file"] || 0,
    functions: functions.length,
    functionsFanIn3: functions.filter((f) => f.fanIn >= 3).length,
    functionsMethodOnly: functions.filter((f) => f.fanIn === 0 && f.methodCalls > 0).length,
    functionsCalled: functions.filter((f) => f.called).length,
    cleanSeams: cleanSeams.length,
    pinned: pinned.length,
    cycles: cycles.length,
    cycleFiles: cycles.reduce((s, c) => s + c.size, 0),
    chatFiles: chatFiles.length,
    chatEdgesOut,
    chatEdgesIn,
  },
  modules: { roots: roots.map(rel), unreachable: unreachableFiles },
  symbols: {
    counts: statusCount,
    rows: symbolRows,
    // То же, но по файлам: «какие экспорты этого файла берут снаружи, какие нет».
    byFile: Object.fromEntries(
      [...new Set(symbolRows.map((r) => r.file))].map((file) => [
        file,
        symbolRows
          .filter((r) => r.file === file)
          .map((r) => ({ name: r.name, status: r.status, line: r.line, kind: r.kind })),
      ]),
    ),
    reexportBarrels: reexportEdges.map((r) => ({ from: rel(r.from), to: rel(r.to), name: r.name })),
  },
  callGraph: {
    note: "fan-in по имени: сумма вызовов всех функций с этим именем; sameNameDecls — сколько таких объявлений",
    functions,
    byName: [...fnByName.entries()]
      .map(([name, fns]) => ({
        name,
        decls: fns.length,
        callSites: (callSitesByName.get(name) || []).length,
        maxFanIn: Math.max(...fns.map((f) => f.fanIn)),
        files: fns.map((f) => f.file),
      }))
      .sort((a, b) => b.maxFanIn - a.maxFanIn),
  },
  seams: {
    rule:
      "чистый шов: есть хотя бы один вызов вне самой функции и в теле нет db. / fs. / process.env / globalThis / " +
      "изменяемой переменной модуля / имени, взятого из process.env или из fs-импорта / функции из child_process. " +
      "Сеть, таймеры и вызовы вглубь не проверяются — это ограничение, а не свойство кода",
    // Список — индексы в callGraph.functions: полные записи не дублируются,
    // иначе JSON раздувается вдвое без новой информации.
    cleanIndexes: cleanSeams.map((f) => fnIndex.get(f)),
    pinnedIndexes: pinned.map((f) => fnIndex.get(f)),
    note: "cleanIndexes и pinnedIndexes — индексы в массиве callGraph.functions; полные записи там, чтобы не дублироваться",
    pinnedByFile: pinnedFilesTop,
  },
  cycles,
  matrix: {
    areas: AREAS,
    matrix: areaMatrix,
    staticImportsByPair: Object.fromEntries(areaPairs),
    chat: {
      files: chatFiles.map(rel),
      out: chatEdgesOut,
      in: chatEdgesIn,
      byOutFile: [...chatOut.entries()].sort((a, b) => b[1] - a[1]),
      byInFile: [...chatIn.entries()].sort((a, b) => b[1] - a[1]),
      topTargets: [...chatOutTargets.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20),
      topSources: [...chatInSources.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20),
    },
  },
  timing: { totalMs: Date.now() - T0, parseMs: parseSum, sourceChars: mods.reduce((s, m) => s + m.text.length, 0) },
};

// ---------------------------------------------------------------- markdown

const MAX_MD_LINES = 250;
const md = [];
const push = (...lines) => md.push(...lines);
const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
const short = (r) => r.replace(/^server\//, "");

push(
  "# Карта серверного кода — 2026-12-01",
  "",
  "Прибор, а не мнение: всё ниже посчитано по дереву `server/src` разбором TypeScript без проверки типов.",
  `Файлов: ${fmt(data.stats.files)}, строк: ${fmt(data.stats.lines)}, статических импортов: ${fmt(data.stats.staticEdges)} (динамических ${fmt(
    data.stats.dynamicEdges,
  )}).`,
  "Ничего не удалено и не изменено; тесты не запускались.",
  "",
  "**Чего эта карта не доказывает.** Она не доказывает, что костыль больше не нужен. Нет импорта — не значит нет причины:",
  "имена приходят строками (`taskflow_*`, реестры, JSON), из тестов, из `import()` по переменной и извне репозитория.",
  "Граф вызовов — по именам, поэтому `run`/`get`/`start` складываются из десятков модулей. «Прибито» — поиск слов в теле,",
  "а не доказательство побочного эффекта.",
  data.stats.roots.length === 1
    ? "Достижимость считается от `src/index.ts`: отдельного входа «регистрация маршрутов» по импортам не нашлось — все маршруты регистрируются из него."
    : `Достижимость считается от входов: ${data.stats.roots.map(short).join(", ")}.`,
  "",
);

// 1
push("## 1. Достижимость на уровне символов", "");
push(
  `Входы: \`${data.stats.roots.map(short).join("`, `")}\`. Достижимо ${fmt(data.stats.reachableFiles)} файлов, ` +
    `недостижимо ${fmt(data.stats.unreachableFiles)}.`,
  "",
  "| Экспортов | берут из достижимого кода | только из недостижимого | только внутри файла | только тесты | не берут вовсе | в недостижимом файле |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  `| ${fmt(data.stats.exports)} | ${fmt(data.stats.exportsUsed)} | ${fmt(data.stats.exportsUsedByUnreachable)} | ${fmt(
    data.stats.exportsInternalOnly,
  )} | ${fmt(data.stats.exportsTestOnly)} | ${fmt(data.stats.exportsUnused)} | ${fmt(data.stats.exportsInUnreachableFiles)} |`,
  "",
);
push("Недостижимые файлы (кандидаты в архив, но сначала — раздел «чего не доказывает»):", "");
if (!unreachableFiles.length) push("- нет", "");
else {
  for (const u of unreachableFiles.slice(0, 12)) push(`- \`${short(u.file)}` + "` — " + `${fmt(u.lines)} строк, ${u.exports} экспортов`);
  if (unreachableFiles.length > 12) push(`- … и ещё ${unreachableFiles.length - 12} (полный список в JSON)`);
  push("");
}
const unusedRows = symbolRows.filter((r) => r.status === "unused").sort((a, b) => a.srcRel.localeCompare(b.srcRel));
push(`Неиспользуемые экспорты — ${fmt(unusedRows.length)}. Примеры (полный список в JSON, поле \`symbols.rows\`):`, "");
if (!unusedRows.length) push("- нет", "");
else {
  for (const r of unusedRows.slice(0, 14)) push(`- \`${r.name}\` (${r.kind}) — \`${short(r.file)}:${r.line}\``);
  if (unusedRows.length > 14) push(`- … и ещё ${fmt(unusedRows.length - 14)}`);
  push("");
}
const internalRows = symbolRows.filter((r) => r.status === "internal-only");
push(
  `Экспорт только для себя — ${fmt(internalRows.length)}: имя не берёт никто снаружи, но внутри файла оно используется.`,
  "Здесь безопасное действие — снять `export`, а не удалять функцию.",
  "Тестами считаются только `src/**/*.test.ts`; `server/test/` в этот прогон не входит (его разбирает inventory.py),",
  "поэтому колонка «только тесты» здесь пуста по построению — не потому, что таких экспортов нет вовсе.",
  "",
);
push("");

// 2
push("## 2. Граф вызовов по именам", "");
push(
  `Функций и методов: ${fmt(data.stats.functions)}; с fan-in ≥ 3 — ${fmt(data.stats.functionsFanIn3)}; зовут только как метод — ` +
    `${fmt(data.stats.functionsMethodOnly)}; без единого видимого вызова — ${fmt(data.stats.functions - data.stats.functionsCalled)}.`,
  "",
  "`fan-in` — число прямых вызовов `имя(...)` вне самого объявления; `как метод` — `obj.имя(...)` с получателем, который",
  "не выглядит чужим. Прямой вызов почти всегда наш, поэтому основное число — первое, а не сумма.",
  "`одноимённых` — сколько в `src` объявлений с этим именем: если больше одного, число общее для них, а не для этого.",
  "",
  "Не считаются вызовы у чужих объектов: имена встроенных методов (`x.push(…)`, `JSON.parse(…)`, `Promise.resolve(…)`)",
  "и любые методы с получателем `db`/`stmt`/`res`/`client`/`console`/`process`/`fs` — иначе первые строки таблицы",
  "занимают `db.prepare` (3 300 раз) и `stmt.get` (2 000 раз). Плата: своё `client.send()` тоже не посчитано —",
  "fan-in здесь занижен, а не завышен.",
  "",
  "| функция | файл | прямых вызовов | как метод | файлов | одноимённых |",
  "| --- | --- | --- | --- | --- | --- |",
);
const topCalled = functions.filter((f) => f.fanIn >= 3).sort((a, b) => b.fanIn - a.fanIn || b.methodCalls - a.methodCalls);
// Одно имя — одна строка: `uid` объявлен 29 раз, и 29 одинаковых строк
// вытеснили бы из таблицы остальные имена. Все объявления — в JSON.
const topUnique = [];
{
  const seen = new Set();
  for (const f of topCalled) {
    if (seen.has(f.name)) continue;
    seen.add(f.name);
    topUnique.push(f);
    if (topUnique.length >= 18) break;
  }
}
for (const f of topUnique) {
  push(
    `| \`${f.name}\` | \`${short(f.file)}:${f.line}\` | ${f.fanIn} | ${f.methodCalls} | ${f.fanInFiles.length} | ${f.sameNameDecls} |`,
  );
}
push("");
push("Кто именно зовёт (первые пять строк таблицы, по файлам):", "");
for (const f of topUnique.slice(0, 5)) {
  push(`- \`${f.name}\` — ${f.fanInFiles.slice(0, 6).map((x) => `\`${short(x)}\``).join(", ")}${f.fanInFiles.length > 6 ? ", …" : ""}`);
}
push("");

// 3
push("## 3. Швы: что режется чисто, а что прибито", "");
push(
  `Чистых швов: ${fmt(data.stats.cleanSeams)} (есть вызовы, в теле нет \`db.\`, \`fs.\`, \`process.env\`, \`globalThis\`, ` +
    `изменяемой переменной модуля и имён оттуда). Прибитых: ${fmt(data.stats.pinned)}.`,
  "",
  "Признак — слова в теле: `db.` — база, `fs.`/`fs (импорт)` — диск, `process.env` — окружение,",
  "`модульное состояние: X` — изменяемая переменная этого модуля, `process.env (переменная X)` — значение, взятое из окружения.",
  "Сверх четырёх признаков задания считаем `child_process` (42 функции): без него «чистой» выглядит обёртка `git()`,",
  "которая запускает процесс. Но вызов вглубь не виден и с ним: `gitOrNull` зовёт `git` и остаётся «чистым» по признакам.",
  "Чего здесь НЕТ вовсе: сеть (`fetch`, `http`, клиенты API) и таймеры. Поэтому «чисто» читать как «нет этих слов в теле»,",
  "а не «безопасно вырезать»: решает человек, глядя на тело и на этот список.",
  "Вложенная функция считается частью внешней: её тело тоже внутри.",
  "",
  "Чистые швы с самым большим fan-in (первые 22):",
  "",
  "| функция | файл | прямых вызовов | как метод | файлов |",
  "| --- | --- | --- | --- | --- |",
);
// тоже одно имя на строку, по той же причине, что и в разделе 2
{
  const seen = new Set();
  let shown = 0;
  for (const f of cleanSeams) {
    if (seen.has(f.name)) continue;
    seen.add(f.name);
    push(`| \`${f.name}\` | \`${short(f.file)}:${f.line}\` | ${f.fanIn} | ${f.methodCalls} | ${f.fanInFiles.length} |`);
    shown += 1;
    if (shown >= 22) break;
  }
}
push("");
push("Крупнейшие прибитые файлы:", "");
push("| файл | прибитых функций | строк | чистых рядом |", "| --- | --- | --- | --- |");
for (const r of pinnedFilesTop.slice(0, 8)) {
  push(`| \`${short(r.file)}\` | ${r.pinned} | ${fmt(r.lines)} | ${r.clean} |`);
}
push("");
push("Самые прибитые функции (по числу разных признаков):", "");
push("| функция | файл | признаки |", "| --- | --- | --- |");
for (const f of pinned.slice(0, 10)) {
  const list = f.markers
    .slice(0, 3)
    .map((x) => `\`${x.marker}\``)
    .join(", ");
  push(`| \`${f.name}\` | \`${short(f.file)}:${f.line}\` | ${list}${f.markers.length > 3 ? ", …" : ""} |`);
}
push("");

// 4
push("## 4. Циклы импортов", "");
push(
  `Колец (компонент сильной связности > 1): ${fmt(data.stats.cycles)}, в них файлов: ${fmt(data.stats.cycleFiles)}. ` +
    `Считаются только статические импорты, ` +
    `и кольца из одних \`import type\` выброшены (\`await import()\` кольцо тоже не образует): с типами колец было бы ` +
    `${fmt(data.stats.cyclesWithTypes)}.`,
  "",
);
if (!cycles.length) push("- нет", "");
else {
  push("| файлов | импортов внутри | файлы (первые 12) |", "| --- | --- | --- |");
  for (const c of cycles.slice(0, 10)) {
    const shown = c.files.slice(0, 12).map((f) => `\`${short(f)}\``).join(", ");
    push(`| ${c.size} | ${c.edges} | ${shown}${c.files.length > 12 ? `, … и ещё ${c.files.length - 12}` : ""} |`);
  }
  if (cycles.length > 10) push(`\nЕщё ${cycles.length - 10} колец — в JSON, поле \`cycles\`.`);
  push("");
  push("Примеры рёбер первого кольца:", "");
  for (const [a, b] of cycles[0].sample.slice(0, 6)) push(`- \`${short(a)}\` → \`${short(b)}\``);
}
push("");

// 5
push("## 5. Матрица «область ↔ область»", "");
push(
  "Области: `chat` — `src/runtime/chat*.ts` и `src/lib/chat*.ts`; `routes`, `runtime`, `lib` — остальные файлы этих папок;",
  "`other` — всё прочее. В клетке — число статических импортов из области строки в область столбца.",
  "Подпапка `src/lib/chatV1/` в область `chat` не входит: шаблон `chat*.ts` — это файлы прямо в папке, как в задании.",
  "",
  "| из \\ в | " + AREAS.join(" | ") + " |",
  "| --- | " + AREAS.map(() => "---").join(" | ") + " |",
);
for (const a of AREAS) {
  push(`| **${a}** | ` + AREAS.map((b) => areaMatrix[a][b]).join(" | ") + " |");
}
push("");
push(
  `Наружу из чата: **${fmt(chatEdgesOut)}** импортов; в чат снаружи: **${fmt(chatEdgesIn)}**. Файлов чата: ${fmt(
    chatFiles.length,
  )}.`,
  "",
);
push("Куда чат тянется чаще всего:", "");
for (const [f, n] of data.matrix.chat.topTargets.slice(0, 6)) push(`- \`${short(f)}\` ← ${n}`);
push("");
push("Кто тянет чат чаще всего:", "");
for (const [f, n] of data.matrix.chat.topSources.slice(0, 6)) push(`- \`${short(f)}\` → ${n}`);
push("");

// подвал
push("");
push(
  `Полные данные (все 569 файлов, все символы, все вызовы, все кольца): \`docs/${JSON_NAME}\`.`,
  `Сгенерировано \`server/scripts/audit/code-map.mjs\` за ${((Date.now() - T0) / 1000).toFixed(1)} с; запуск из \`server/\`: \`node scripts/audit/code-map.mjs\`.`,
  `Строк разбора: ${fmt(parseSum)} мс из ${fmt(Date.now() - T0)} мс общего прогона.`,
);

// Резка markdown по потолку строк: последняя строка поясняет, что отчёт урезан.
let mdText = md.join("\n");
const lines = mdText.split("\n");
if (lines.length > MAX_MD_LINES) {
  const cut = lines.slice(0, MAX_MD_LINES - 1);
  cut.push(
    `… отчёт урезан до ${MAX_MD_LINES} строк; полные списки — в \`docs/${JSON_NAME}\`.`,
  );
  mdText = cut.join("\n");
}

// ---------------------------------------------------------------- запись и сводка

fs.mkdirSync(DOCS, { recursive: true });
fs.writeFileSync(path.join(DOCS, JSON_NAME), JSON.stringify(data, null, 1) + "\n", "utf8");
fs.writeFileSync(path.join(DOCS, MD_NAME), mdText + "\n", "utf8");

const sec = (Date.now() - T0) / 1000;
const out = [
  `карта кода: ${fmt(data.stats.files)} файлов, ${fmt(data.stats.lines)} строк, разбор ${fmt(parseSum)} мс, всего ${sec.toFixed(1)} с`,
  `символы: ${fmt(data.stats.exports)} экспортов → снаружи ${fmt(data.stats.exportsUsed)}, только из недостижимого ${fmt(
    data.stats.exportsUsedByUnreachable,
  )}, только внутри ${fmt(
    data.stats.exportsInternalOnly,
  )}, только тесты ${fmt(data.stats.exportsTestOnly)}, не берут ${fmt(data.stats.exportsUnused)}, в недостижимом ${fmt(
    data.stats.exportsInUnreachableFiles,
  )}`,
  `файлов недостижимо: ${fmt(data.stats.unreachableFiles)}`,
  `функций: ${fmt(data.stats.functions)}, fan-in ≥ 3: ${fmt(data.stats.functionsFanIn3)}, без видимых вызовов: ${fmt(
    data.stats.functions - data.stats.functionsCalled,
  )}`,
  `чистых швов: ${fmt(data.stats.cleanSeams)}, прибитых: ${fmt(data.stats.pinned)}`,
  `циклов импортов: ${fmt(data.stats.cycles)} (файлов в них ${fmt(data.stats.cycleFiles)})`,
  `чат → остальной src: ${fmt(chatEdgesOut)} импортов, остальной src → чат: ${fmt(chatEdgesIn)}`,
  `прибитые файлы (топ-5):`,
  ...pinnedFilesTop.slice(0, 5).map((r) => `  ${short(r.file)} — ${r.pinned} прибитых функций, ${fmt(r.lines)} строк`),
  `отчёт: docs/${MD_NAME} (${lines.length > MAX_MD_LINES ? MAX_MD_LINES : lines.length} строк), docs/${JSON_NAME}`,
];
console.log(out.join("\n"));
