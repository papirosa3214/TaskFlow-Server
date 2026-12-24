// Карточка починки старого образца — для тестов архива и чтения.
//
// С 19.11.2026 сервер таких карточек не создаёт (тревога живёт в
// system_alerts), но уже существующие открытые карточки не удаляются: их
// видят «Состояние системы» и сторожа. Здесь собираем такую карточку руками —
// ровно так, как её писала прежняя версия raiseIncident.
import crypto from "node:crypto";
import db from "../../src/db.js";
import { INCIDENT_NOTIFICATION_TYPE } from "../../src/lib/incidents.js";

export function legacyIncidentCard(input: {
  key: string;
  title: string;
  description: string;
  priority?: number;
}): { taskId: string; created: boolean } {
  const existing = db
    .prepare(
      "SELECT id FROM tasks WHERE incident_key = ? AND status = 'active' AND archived_at IS NULL LIMIT 1",
    )
    .get(input.key) as { id: string } | undefined;
  if (existing) return { taskId: existing.id, created: false };

  const owner = (db.prepare("SELECT id FROM users WHERE role = 'owner' LIMIT 1").get() as
    | { id: string }
    | undefined)?.id;
  if (!owner) throw new Error("нет владельца в базе теста");

  const id = crypto.randomUUID();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO tasks (
         id, title, description, priority, creator_id, status, agent_state,
         project_id, service_hidden, incident_key
       ) VALUES (?, ?, ?, ?, ?, 'active', NULL, NULL, 1, ?)`,
    ).run(id, input.title, input.description, input.priority ?? 2, owner, input.key);
    db.prepare(
      `INSERT INTO notifications (id, user_id, type, task_id, text, actor_id)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    ).run(crypto.randomUUID(), owner, INCIDENT_NOTIFICATION_TYPE, id, input.title.slice(0, 200));
  })();
  return { taskId: id, created: true };
}
