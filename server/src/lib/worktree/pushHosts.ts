// Отправка main во все git-хосты после автослияния (владелец 19.10.2026:
// «только fast-forward, с бэкапом, отказ — в журнал и сторожу»).
// LOCK-WORKTREE-MANAGER-20261019.
//
// Автослияние двигает только локальный main на .110. Здесь он уезжает на
// каждый remote живого репозитория (Gitea, GitHub, …). Правила те же, что у
// ручного `infra-ops/git-sync/git-sync.sh`:
// - никакого --force: на хосте есть коммиты, которых нет у нас, — отказ,
//   хост не трогаем, разбирает ответственный за интеграцию;
// - перед записью вершина хоста кладётся в ветку-бэкап;
// - два remote с одним адресом — один хост.
// Итог последнего прохода лежит в `push-status.json` — его читает сторож
// автослияния (`worktreeMergeWatcher.ts`).

import fs from "node:fs";
import path from "node:path";

import {
  gitFailureReason,
  gitIsAncestor,
  gitNetwork,
  worktreesBase,
} from "./paths.js";

const NET_TIMEOUT_MS = 120_000;
const BRANCH = "main";
/** Ветки-бэкапы старше этого срока убираются с хоста (владелец 19.10.2026). */
export const BACKUP_KEEP_DAYS = 30;

export type HostPushState = "pushed" | "in_sync" | "diverged" | "failed";

export interface HostPushResult {
  remote: string;
  state: HostPushState;
  detail?: string;
  backup?: string;
  /** Сколько старых веток-бэкапов убрано с хоста в этом проходе. */
  pruned?: number;
}

export interface PushStatus {
  at: string;
  main_sha: string;
  results: HostPushResult[];
}

/** Remotes репозитория без дублей по адресу (порядок — как в git remote). */
export function uniqueRemotes(cwd: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const remote of gitNetwork(cwd, ["remote"]).split("\n").filter(Boolean)) {
    const url = gitNetwork(cwd, ["remote", "get-url", remote])
      .replace(/\.git$/, "")
      .replace(/\/$/, "");
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(remote);
  }
  return out;
}

export function pushToHost(
  cwd: string,
  remote: string,
  stamp: string,
): HostPushResult {
  try {
    gitNetwork(cwd, ["fetch", "--quiet", remote, BRANCH], NET_TIMEOUT_MS);
  } catch (error) {
    const text = gitFailureReason(error);
    // Пустой хост: ветки ещё нет — первая отправка без бэкапа.
    if (
      !/couldn't find remote ref|не удалось найти внешнюю ссылку/i.test(text)
    ) {
      return { remote, state: "failed", detail: `fetch: ${text}` };
    }
  }
  const local = gitNetwork(cwd, ["rev-parse", BRANCH]);
  const tracking = `refs/remotes/${remote}/${BRANCH}`;
  let hostTip: string | null = null;
  try {
    hostTip = gitNetwork(cwd, ["rev-parse", "--verify", "--quiet", tracking]);
  } catch {
    hostTip = null;
  }
  if (hostTip === local) return { remote, state: "in_sync" };
  if (hostTip && !gitIsAncestor(cwd, hostTip, local)) {
    return {
      remote,
      state: "diverged",
      detail: `на хосте ${hostTip.slice(0, 9)} — есть коммиты, которых нет в main; хост не тронут`,
    };
  }
  let backup: string | undefined;
  if (hostTip) {
    backup = `backup-${remote}-${BRANCH}-${stamp}`;
    try {
      gitNetwork(
        cwd,
        ["push", "--quiet", remote, `${hostTip}:refs/heads/${backup}`],
        NET_TIMEOUT_MS,
      );
    } catch (error) {
      // Без бэкапа запись не делаем: он и превращает необратимое в обратимое.
      return {
        remote,
        state: "failed",
        detail: `бэкап не создан: ${gitFailureReason(error)}`,
      };
    }
  }
  try {
    gitNetwork(
      cwd,
      ["push", "--quiet", remote, `${BRANCH}:refs/heads/${BRANCH}`],
      NET_TIMEOUT_MS,
    );
  } catch (error) {
    return { remote, state: "failed", detail: gitFailureReason(error), backup };
  }
  return { remote, state: "pushed", backup };
}

function statusFile(): string {
  return path.join(worktreesBase(), "push-status.json");
}

export function loadPushStatus(): PushStatus | null {
  try {
    return JSON.parse(fs.readFileSync(statusFile(), "utf8")) as PushStatus;
  } catch {
    return null;
  }
}

const BACKUP_STAMP = /^(\d{8})-(\d{6})$/;

/**
 * Убрать с хоста ветки-бэкапы старше BACKUP_KEEP_DAYS. Трогаем только имена
 * строго формата `backup-<remote>-main-ГГГГММДД-ЧЧММСС` (его пишут и эта
 * отправка, и `infra-ops/git-sync/git-sync.sh`); дата — из имени. Самый
 * свежий бэкап остаётся всегда, даже если он старше срока.
 */
export function pruneBackups(
  cwd: string,
  remote: string,
  now = new Date(),
): number {
  const prefix = `backup-${remote}-${BRANCH}-`;
  const names = gitNetwork(
    cwd,
    ["ls-remote", "--heads", remote, `refs/heads/${prefix}*`],
    NET_TIMEOUT_MS,
  )
    .split("\n")
    .map((line) => line.split("\t")[1]?.replace("refs/heads/", "") ?? "")
    .filter(
      (name) =>
        name.startsWith(prefix) && BACKUP_STAMP.test(name.slice(prefix.length)),
    )
    .sort();
  if (names.length <= 1) return 0;
  const cutoff = now.getTime() - BACKUP_KEEP_DAYS * 24 * 60 * 60 * 1000;
  const stale = names.slice(0, -1).filter((name) => {
    const [, d, t] = name.slice(prefix.length).match(BACKUP_STAMP)!;
    const at = Date.UTC(
      +d.slice(0, 4),
      +d.slice(4, 6) - 1,
      +d.slice(6, 8),
      +t.slice(0, 2),
      +t.slice(2, 4),
      +t.slice(4, 6),
    );
    return at < cutoff;
  });
  if (!stale.length) return 0;
  gitNetwork(
    cwd,
    ["push", "--quiet", remote, ...stale.map((name) => `:refs/heads/${name}`)],
    NET_TIMEOUT_MS,
  );
  return stale.length;
}

/** Отправить main во все хосты и записать итог для сторожа. */
export function pushMainToHosts(cwd: string): PushStatus {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..*$/, "")
    .replace("T", "-");
  let results: HostPushResult[];
  try {
    results = uniqueRemotes(cwd).map((remote) => {
      const result = pushToHost(cwd, remote, stamp);
      if (result.state === "pushed" || result.state === "in_sync") {
        try {
          result.pruned = pruneBackups(cwd, remote);
        } catch (error) {
          // Уборка — гигиена: её сбой не отменяет состоявшуюся отправку.
          result.detail = `уборка бэкапов не прошла: ${gitFailureReason(error)}`;
        }
      }
      return result;
    });
  } catch (error) {
    results = [{ remote: "*", state: "failed", detail: gitFailureReason(error) }];
  }
  const status: PushStatus = {
    at: new Date().toISOString(),
    main_sha: (() => {
      try {
        return gitNetwork(cwd, ["rev-parse", BRANCH]);
      } catch {
        return "";
      }
    })(),
    results,
  };
  try {
    fs.mkdirSync(worktreesBase(), { recursive: true });
    fs.writeFileSync(statusFile(), JSON.stringify(status, null, 2));
  } catch {
    /* без файла сторож увидит устаревший статус — это тоже сигнал */
  }
  return status;
}
