import { defineConfig } from "vitest/config";

// Сторож тестов на уровне самого vitest (владелец 02.12.2026: «чтобы такой
// хуйни больше никогда не видел»). До этого запрет жил только в
// `.claude/hooks/guard_tests.py` и ловил лишь Claude Code: Hermes и роли
// TaskFlow запускают bash напрямую, мимо хука. 02.12.2026 полный прогон
// (`npx vitest run`, 672 файла, 28 потоков) поднял loadavg выше 10 и занял
// машину. Теперь запрет стоит там, где его не обойти: в конфиге прогона.
//
// Правило (INDEX.md, «Тесты сервера — не класть .110»): точечно — явный список
// файлов и не больше 4 потоков. Полный прогон — только осознанно:
// `ALLOW_FULL_TESTS=1` (или CI, где шарды гоняются на отдельном раннере).
const POSITIONAL_COMMANDS = new Set(["run", "watch", "dev", "benchmark", "list", "related", "typecheck"]);
const CLI_ARGS = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
// «related <файл>» фильтрует по зависимостям — это тоже точечный запуск.
const TARGETS = CLI_ARGS.filter((arg) => !POSITIONAL_COMMANDS.has(arg));
const FULL_RUN = TARGETS.length === 0;
const FULL_RUN_ALLOWED = process.env.ALLOW_FULL_TESTS === "1" || Boolean(process.env.CI);

if (FULL_RUN && !FULL_RUN_ALLOWED) {
  throw new Error(
    [
      "Стоп: полный прогон vitest запрещён на .110.",
      "672 файла × импорт всего сервера = 28 потоков, loadavg > 10, живые сервисы без процессора.",
      "Гоняй точкой: npx vitest run test/<файл>.test.ts --maxWorkers=4",
      "Если полный прогон действительно нужен — ALLOW_FULL_TESTS=1 (потоков всё равно будет не больше 4).",
      "Правило: INDEX.md, «Тесты сервера — не класть .110».",
    ].join("\n"),
  );
}

// Полный прогон, когда его разрешили явно, всё равно не должен съедать машину:
// потолок 4 вместо «по числу ядер» (правило проекта: --maxWorkers=4).
const maxWorkers = Math.min(4, Math.max(1, Number(process.env.VITEST_MAX_WORKERS) || 4));

export default defineConfig({
  test: {
    // macOS поверх SMB плодит рядом с исходниками AppleDouble-файлы
    // (test/._agent-inbox.test.ts и т.п.) — vitest подбирает их как тесты
    // и падает на «Invalid Character». Исключаем.
    exclude: ["**/node_modules/**", "**/._*"],
    // setupFiles грузится и выполняется ПОЛНОСТЬЮ раньше, чем vitest
    // импортирует сам файл теста — это единственный надёжный момент,
    // чтобы выставить DB_PATH до того, как db.ts (модульный синглтон,
    // открывает `new Database(DB_PATH)` на верхнем уровне при импорте —
    // см. db.ts) откроет хоть что-то. Поставить DB_PATH в самом файле
    // теста НЕ сработает: `import` в ES-модулях поднимается наверх при
    // разборе файла, раньше любого кода теста, который стоял бы над ним.
    setupFiles: ["./test/setup.ts"],
    // Полный прогон идёт по 28 потокам: каждый файл импортирует сервер
    // целиком (только импорт занимает сотни секунд суммарно), и на пике
    // загрузки тест, зелёный в одиночку, не укладывался в дефолтные 5 с —
    // падал по таймауту, а не по логике (readyDispatchBridge и др.).
    // Поднимаем лимит: тот же полный прогон с 30 с даёт стабильный
    // результат без таймаутов. Это исправление изоляции прогона, а не
    // ослабление проверок: сами assertion’ы не менялись.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    ...(maxWorkers ? { maxWorkers } : {}),
  },
});
