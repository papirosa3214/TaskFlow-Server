#!/usr/bin/env node
// Гейт «мусор не растёт» (владелец 01.12.2026).
//
// Зачем: агенты правили код, но старое не удаляли, а выключали. Старое и новое
// живут параллельно, логика размазана по двум путям, и «всё сделано» не значит
// «работает». Прибор (`inventory.py`) это уже считает, но счётчик сам по себе
// ничего не запрещает: число растёт тихо, пока никто не смотрит.
//
// Здесь счётчик превращается в запрет. Числа берутся из истории прибора
// (`docs/audit-history.json`), сравниваются с планкой (`docs/audit-baseline.json`,
// лучший достигнутый результат). Стало хуже планки — гейт падает и называет
// метрику. Поднять планку можно только руками и в том же коммите, где это
// объяснено: тогда рост виден в ревью, а не прячется.
//
// Чего гейт НЕ делает: он не ищет мусор (это `inventory.py`, `code-map.mjs`) и
// не решает, нужен ли костыль — только не даёт мусору расти молча.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, "..", "..", "..");

/** Метрики прибора и как их называть человеку. */
export const METRICS = {
  dead_files: "мёртвые файлы",
  dead_exports: "мёртвые экспорты",
  test_only: "живёт только на тесте",
  lying_comments: "противоречивые комментарии",
  parallel: "параллельные пути одной логики",
  clones: "клоны функций",
};

/** Планка по каждой метрике: лучшее ДО текущего среза, иначе явная планка.
 *
 *  Именно «до»: если брать минимум вместе с последним замером, улучшение сразу
 *  становится планкой и сравнение всегда даёт ноль — гейт перестаёт видеть
 *  и рост, и улучшение (поймано тестом 01.12.2026). */
export function baselineFrom(history, explicit) {
  const best = {};
  // Последний замер — это то, что проверяем; планка строится по предыдущим.
  for (const entry of history.slice(0, -1)) {
    for (const [key, value] of Object.entries(entry?.counts ?? {})) {
      if (typeof value !== "number") continue;
      if (best[key] === undefined || value < best[key]) best[key] = value;
    }
  }
  // Явная планка сильнее истории: она ставится человеком осознанно.
  for (const [key, value] of Object.entries(explicit?.counts ?? {})) {
    if (typeof value === "number") best[key] = value;
  }
  return best;
}

/** Сравнить текущий срез с планкой. Возвращает расхождения, а не бросает:
 *  CLI решает, что делать, тест проверяет разбор отдельно. */
export function evaluate(history, explicit) {
  const current = history.length ? history[history.length - 1].counts ?? {} : {};
  const baseline = baselineFrom(history, explicit);
  const regressions = [];
  const improved = [];
  for (const key of Object.keys(METRICS)) {
    const now = current[key];
    const was = baseline[key];
    if (typeof now !== "number") continue;
    if (typeof was === "number" && now > was) {
      regressions.push({ key, label: METRICS[key], now, was, delta: now - was });
    } else if (typeof was === "number" && now < was) {
      improved.push({ key, label: METRICS[key], now, was, delta: now - was });
    }
  }
  return { current, baseline, regressions, improved };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function main() {
  const root = process.env.TASKFLOW_GATE_ROOT
    ? resolve(process.env.TASKFLOW_GATE_ROOT)
    : DEFAULT_ROOT;
  const historyPath = join(root, "docs", "audit-history.json");
  const baselinePath = join(root, "docs", "audit-baseline.json");
  if (!existsSync(historyPath)) {
    console.log(`[gate] истории прибора нет (${historyPath}) — нечего сверять, пропускаю`);
    return 0;
  }
  const history = readJson(historyPath);
  if (!Array.isArray(history) || !history.length) {
    console.log("[gate] история прибора пуста — пропускаю");
    return 0;
  }
  const explicit = readJson(baselinePath) ?? undefined;
  const { regressions, improved } = evaluate(history, explicit);

  for (const row of improved) {
    console.log(`[gate] лучше: ${row.label} ${row.was} → ${row.now}`);
  }
  if (!regressions.length) {
    console.log("[gate] мусор не вырос");
    return 0;
  }
  for (const row of regressions) {
    console.error(
      `[gate] СТАЛО ХУЖЕ: ${row.label} ${row.was} → ${row.now} (+${row.delta})`,
    );
  }
  console.error(
    "[gate] Правило владельца 01.12.2026: новое вместо старого, а не рядом со старым.\n" +
      "        Либо удали выключенный путь, либо перенеси его в архив, либо сними то, что добавил.\n" +
      "        Если рост осознанный — обнови docs/audit-baseline.json в этом же коммите\n" +
      "        с объяснением, зачем планка поднимается.",
  );
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main());
}
