// JWT keys are private instance configuration; never embed keys or old key values in source.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import os from "node:os";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = process.env.VITEST
  ? process.env.TASKFLOW_TEST_ENV_FILE
  : process.env.TASKFLOW_ENV_FILE || path.join(process.env.TASKFLOW_CONFIG_DIR || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "taskflow", "config"), ".env");

/**
 * Подтянуть server/.env в окружение процесса целиком.
 *
 * Раньше файл читался только по дороге за JWT_SECRET и только когда того нет
 * в окружении — из-за чего любая ДРУГАЯ настройка в .env (например,
 * TASKFLOW_LAN_NO_AUTH — вход без пароля из домашней сети) могла остаться
 * непрочитанной. Значения, уже заданные снаружи, loadEnvFile не перетирает.
 */
export function loadEnvFile(): void {
  if (ENV_PATH && fs.existsSync(ENV_PATH)) process.loadEnvFile(ENV_PATH);
}

export function ensureJwtSecret(): void {
  loadEnvFile();
  if (process.env.JWT_SECRET) return;

  if (!ENV_PATH) throw new Error("Tests must inject an isolated JWT_SECRET");
  const secret = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(ENV_PATH), { recursive: true, mode: 0o700 });
  // 0o600 — читает и пишет только владелец файла, тот же уровень доступа,
  // что и у server/taskflow.db по умолчанию в этой ОС.
  fs.appendFileSync(ENV_PATH, `\nJWT_SECRET=${secret}\n`, { mode: 0o600 });
  hardenEnvFile();
  process.env.JWT_SECRET = secret;
}

/**
 * Закрыть server/.env от всех, кроме владельца файла.
 *
 * `mode: 0o600` в writeFileSync действует ТОЛЬКО на новый файл: если .env
 * уже создан, права не меняются. Плюс на каталоге server/ висел
 * default-ACL `u:tfrole:rwx` — по нему НОВЫЕ файлы наследовали доступ
 * пользователя tfrole, под которым работают роли (localRoleOperations.ts,
 * `sudo -n -u tfrole /bin/bash -c`). Итог: роль через свой bash читала
 * server/.env целиком — JWT_SECRET, GOOGLE_CLIENT_SECRET, LIVEKIT_API_SECRET,
 * RAGFLOW_TOKEN, — подделывала JWT владельца и получала полный доступ к API
 * (24.10.2026, аудит безопасности).
 *
 * Что здесь:
 *  - снять все расширенные ACL с файла (setfacl -b) — наследование от
 *    каталога и ручные права на tfrole;
 *  - поставить 0600 — читает и пишет только владелец.
 *
 * Права чинятся на каждом старте: если кто-то (или другая программа)
 * расширит доступ позже, следующий запуск сервера его закроет.
 */
/**
 * Закрыть основной репозиторий от пользователя ролей (tfrole).
 *
 * Проблема (аудит 24.10.2026): на каталогах репозитория висел ACL
 * `u:tfrole:rwx`. Роли работают в СВОИХ рабочих копиях
 * (~/.local/state/taskflow-runs/worktrees/<task_id>), и доступ к ним
 * выдаётся отдельно (grantRoleAccess в localRoleOperations.ts) — замысла
 * в доступе к основному репозиторию не было.
 *
 * Что это давало роли:
 *  - запись в server/src/** и server/dist/** (dist — исполняемый код
 *    сервера: systemd запускает `node dist/index.js`);
 *  - запись в .git/config → подмена core.hooksPath → выполнение кода роли
 *    при следующем коммите владельца (тот идёт от taskflow, с его
 *    секретами в окружении) — полная эскалация без push;
 *  - запись в .git/refs/heads/** → попытка сдвинуть ветку main;
 *  - чтение server/taskflow.db (mode 674) → api_token владельца,
 *    password_hash всех пользователей, вся переписка чатов.
 *
 * Как чинится: скрипт scripts/harden-repo-access.sh. Права переустанавливаются
 * на каждом старте — если что-то (или кто-то) их расширит позже, следующий
 * запуск сервера снова закроет доступ.
 *
 * Ошибки не роняют старт: сервер должен подняться даже без setfacl.
 */
export function hardenRepoAccess(): void {
  const script = path.join(__dirname, "..", "scripts", "harden-repo-access.sh");
  if (!fs.existsSync(script)) return;
  try {
    // Скрипт сам разбирается с путём (первый аргумент) и молчит, если
    // репозитория нет. Таймаут — чтобы старт не завис.
    execFileSync("/bin/bash", [script, path.join(__dirname, "..", "..")], {
      stdio: "ignore",
      timeout: 30_000,
    });
  } catch (error) {
    console.warn(
      "[env] не удалось закрыть доступ ролей к репозиторию:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function hardenEnvFile(): void {
  if (!ENV_PATH || !fs.existsSync(ENV_PATH)) return;
  try {
    // setfacl -b — снять расширенные ACL целиком (включая default-наследие).
    execFileSync("setfacl", ["-b", ENV_PATH], { stdio: "ignore", timeout: 5000 });
  } catch {
    // setfacl нет в системе или не хватило прав — chmod ниже всё равно
    // закрывает файл для group/other; расширенные ACL останутся, поэтому
    // сообщаем в журнал, а не молчим.
    console.warn("[env] setfacl не сработал: права server/.env закрыты только chmod");
  }
  try {
    fs.chmodSync(ENV_PATH, 0o600);
  } catch (error) {
    console.warn(
      "[env] не удалось закрыть права server/.env:",
      error instanceof Error ? error.message : error,
    );
  }
}
