import { defineConfig } from "vitest/config";

// Тесты хоста живут своей папкой: в server/ их быть не должно, хост ставится
// на маку отдельным пакетом и по чужому vitest-конфигу не запускается.

// Сторож тестов, как в server/ (владелец 02.12.2026: «добавить такой же сторож
// в host/»). Полный прогон без явных файлов запрещён: 02.12.2026 такой прогон
// в server/ (672 файла, 28 потоков) поднял loadavg выше 10 и занял машину.
// Здесь файлов пока 7, но правило одно на репозиторий — и оно должно стоять
// там, где его не обойти: .claude/hooks/guard_tests.py ловит только Claude Code,
// а Hermes и роли TaskFlow запускают bash напрямую.
// Правило: INDEX.md, «Тесты сервера — не класть .110».
const POSITIONAL_COMMANDS = new Set(["run", "watch", "dev", "benchmark", "list", "related", "typecheck"]);
const CLI_ARGS = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
const TARGETS = CLI_ARGS.filter((arg) => !POSITIONAL_COMMANDS.has(arg));
const FULL_RUN = TARGETS.length === 0;
const FULL_RUN_ALLOWED = process.env.ALLOW_FULL_TESTS === "1" || Boolean(process.env.CI);

if (FULL_RUN && !FULL_RUN_ALLOWED) {
  throw new Error(
    [
      "Стоп: полный прогон vitest запрещён на .110.",
      "Гоняй точкой: npx vitest run test/<файл>.test.ts --maxWorkers=4",
      "Если полный прогон действительно нужен — ALLOW_FULL_TESTS=1 (потоков всё равно будет не больше 4).",
      "Правило: INDEX.md, «Тесты сервера — не класть .110».",
    ].join("\n"),
  );
}

const maxWorkers = Math.min(4, Math.max(1, Number(process.env.VITEST_MAX_WORKERS) || 4));

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Тест против фейкового шлюза поднимает сокет и ждёт обрыва/переподключения —
    // дефолтных 5 секунд ему мало.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers,
  },
});
