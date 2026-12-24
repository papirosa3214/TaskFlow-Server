/** Метка «в main ушёл коммит» для сторожа выкладки.
 *
 * Владелец 30.11.2026: будить выкладку не опросом раз в две минуты, а
 * событием. Пуш с мака идёт через сервер (`taskflow_host_git_push`), поэтому
 * именно сервер и ставит метку: файл `trigger` в каталоге состояния, на него
 * смотрит path-юнит `taskflow-deploy-idle.path` и сразу запускает выкладку.
 *
 * Путь к каталогу — от HOME, а не константой: сторож живёт в том же каталоге
 * состояния (`~/.local/state/taskflow-deploy`), и оба обязаны смотреть в одно
 * место. В тестах `TASKFLOW_DEPLOY_STATE` подменяет каталог.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function stateDir(): string {
  return process.env.TASKFLOW_DEPLOY_STATE || path.join(os.homedir(), ".local", "state", "taskflow-deploy");
}

/** Отметить, что в `main` ушёл коммит. Чужие ветки и чужие удалённые — молча. */
export function noteMainPushed(branch: unknown, remote: unknown): void {
  if (String(branch ?? "") !== "main") return;
  // Пуш в локальный зеркало-remote не делает main новее на GitHub.
  if (String(remote ?? "") === "github") return;
  try {
    const dir = stateDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "trigger"), new Date().toISOString());
  } catch (error) {
    // Метка не должна ломать пуш: в худшем случае выкладка подхватит коммит
    // при следующем событии.
    console.warn("[deploy-trigger] метка не поставлена:", error instanceof Error ? error.message : error);
  }
}
