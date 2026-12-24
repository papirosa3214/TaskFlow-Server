import { hasOnlyBranchCoordination } from "./branchCoordination.js";
import { branchRoot, branchCards } from "./branchPlan.js";
import db from "../db.js";
import { activeInProcessRun } from "./inProcessRun.js";
import { listFactoryRuns, listNodeRuns } from "../lib/factoryStore.js";
import type { FactoryRunStatus } from "../lib/factoryTypes.js";

const ACTIVE_RUN_STATUSES: readonly FactoryRunStatus[] = ["queued", "running", "blocked", "waiting_owner"];

/** Read only: последний запуск фабрики по карточке — источник статуса запуска и ошибки. */
export function taskExecutionState(taskId: string) {
  const rootId = branchRoot(taskId);
  const isChild = rootId !== taskId;
  const isBranchRoot = !isChild && branchCards(taskId).length > 1;
  const task = db.prepare("SELECT agent_state, status FROM tasks WHERE id=?").get(taskId) as
    | { agent_state: string | null; status: string }
    | undefined;
  const runs = listFactoryRuns({ taskId, limit: 20 });
  const activeRun = runs.find((run) => ACTIVE_RUN_STATUSES.includes(run.status)) ?? null;
  const latestRun = activeRun ?? runs[0] ?? null;
  const nodeRuns = latestRun ? listNodeRuns(latestRun.id) : [];
  const activeLegacy = Boolean(activeInProcessRun(taskId));
  const factoryStatus = latestRun?.status ?? null;
  let status = "idle";
  let error: string | null = null;
  if (latestRun) {
    if (factoryStatus === "queued") status = "queued";
    else if (factoryStatus === "running") status = "running";
    else if (factoryStatus === "blocked") {
      status = "blocked";
      error = latestRun.error ?? null;
    } else if (factoryStatus === "waiting_owner") status = "review";
    else if (factoryStatus === "failed") {
      status = "failed";
      error = latestRun.error ?? "Запуск фабрики завершился ошибкой.";
    } else if (factoryStatus === "cancelled") status = "idle";
    else if (factoryStatus === "succeeded") status = "idle";
  }
  if (status === "idle" && activeLegacy) status = "running";
  if (status === "idle" && task?.agent_state) status = task.agent_state;
  const busy = Boolean(activeRun) || activeLegacy || task?.agent_state === "in_progress";
  return {
    status,
    busy,
    scheme: null,
    branch_root_task_id: isChild ? rootId : null,
    can_launch: Boolean(task), // The run endpoint authenticates the owner and recovers state.
    can_change_executor: !isBranchRoot && !isChild && !busy,
    can_use_plan: !isChild && (!busy || hasOnlyBranchCoordination(taskId)),
    error,
    factory_run_id: latestRun?.id ?? null,
    factory_status: factoryStatus,
    node_runs: nodeRuns.map((nr) => ({
      id: nr.id,
      node_key: nr.node_key,
      attempt: nr.attempt,
      status: nr.status,
      error: nr.error,
      available_at: nr.available_at,
      started_at: nr.started_at,
      finished_at: nr.finished_at,
    })),
    product: latestRun?.result ?? null,
  };
}
