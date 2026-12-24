import db from "../db.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Legacy API/storage IDs are retained so existing thread preferences survive. */
export type ChatWorkflowDefinition = {
  id: string;
  order?: number;
  title: string;
  instruction: string;
};

export type ChatWorkflowNote = {
  id: string;
  title: string;
  enabled: boolean;
  updated_at: string;
};

function ensureTables() {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_workflow_toggles (
    chat_id TEXT NOT NULL,
    workflow_note_id TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (chat_id, workflow_note_id)
  )`);

}

export function workflowsDirectory(): string {
  return process.env.TASKFLOW_WORKFLOWS_DIR ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../workflows");
}

/** Подходы лежат в прежней папке server/workflows для совместимости. */
export function loadWorkflowDefinitions(dir = workflowsDirectory()): ChatWorkflowDefinition[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const result: ChatWorkflowDefinition[] = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as Partial<ChatWorkflowDefinition>;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const title = typeof raw.title === "string" ? raw.title.trim() : "";
      const instruction = typeof raw.instruction === "string" ? raw.instruction.trim() : "";
      const order = typeof raw.order === "number" ? raw.order : 99;
      if (id && title && instruction) result.push({ id, order, title, instruction });
    } catch {
      /* битый файл не должен ронять чат */
    }
  }
  return result.sort((a, b) => (a.order ?? 99) - (b.order ?? 99) || a.title.localeCompare(b.title));
}

function enabledWorkflowIds(chatId: string): Set<string> {
  ensureTables();
  return new Set(
    (db.prepare("SELECT workflow_note_id FROM chat_workflow_toggles WHERE chat_id=? AND enabled=1").all(chatId) as Array<{ workflow_note_id: string }>)
      .map((r) => r.workflow_note_id),
  );
}

export function listChatWorkflows(chatId: string): ChatWorkflowNote[] {
  ensureTables();
  const definitions = loadWorkflowDefinitions();
  const rows = db.prepare("SELECT workflow_note_id, enabled, updated_at FROM chat_workflow_toggles WHERE chat_id=?")
    .all(chatId) as Array<{ workflow_note_id: string; enabled: number; updated_at: string }>;
  const byId = new Map(rows.map((r) => [r.workflow_note_id, r]));
  const active = definitions.find(w => Number(byId.get(w.id)?.enabled ?? 0) === 1)?.id;
  return definitions.map((w) => {
    const row = byId.get(w.id);
    return {
      id: w.id,
      title: w.title,
      enabled: w.id === active,
      updated_at: String(row?.updated_at ?? ""),
    };
  });
}

export function setChatWorkflowEnabled(chatId: string, workflowId: string, enabled: boolean): { ok: true } {
  ensureTables();
  if (!loadWorkflowDefinitions().some((w) => w.id === workflowId)) throw new Error("Подход к работе не найден");
  db.transaction(() => {
    if (enabled) {
      db.prepare("UPDATE chat_workflow_toggles SET enabled=0, updated_at=datetime('now') WHERE chat_id=?")
        .run(chatId);
    }
    db.prepare(`
      INSERT INTO chat_workflow_toggles(chat_id, workflow_note_id, enabled, updated_at)
      VALUES (?,?,?,datetime('now'))
      ON CONFLICT(chat_id, workflow_note_id) DO UPDATE SET enabled=excluded.enabled, updated_at=datetime('now')
    `).run(chatId, workflowId, enabled ? 1 : 0);
  })();
  return { ok: true };
}

/** Выбор влияет только на поведение в существующем ходе. Старый progress не читается и не изменяется. */
export function enabledWorkflowPrompt(chatId: string): string | null {
  const enabled = enabledWorkflowIds(chatId);
  const approach = loadWorkflowDefinitions().find(w => enabled.has(w.id));
  if (!approach) return null;
  return [
    `Фоновый подход к работе: ${approach.title}.`,
    "Это предпочтение поведения, а не новая задача, этап или разрешение. Текущий режим, цель, план и ограничения владельца сохраняются. Не делай отдельный прогон, не добавляй этапы, не задерживай ответ и не исследуй постороннее. Применяй подсказку только когда она уместна в текущем поручении и разрешена доступными инструментами.",
    approach.instruction,
  ].join("\n");
}
