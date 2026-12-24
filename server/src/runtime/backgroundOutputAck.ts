import db from "../db.js";

/** A final, fully read tool result must not trigger another model turn. */
export function acknowledgeBackgroundOutput(jobId: string, chatId: string): void {
  db.prepare(`UPDATE chat_message_queue
    SET payload_json=json_set(payload_json, '$.backgroundOutputRead', 1)
    WHERE delivery_id=? AND chat_id=? AND status IN ('pending','picked')`)
    .run(`bg:${jobId}`, chatId);
}

export function backgroundOutputWasRead(queueRowId: string): boolean {
  const row = db.prepare(`SELECT json_extract(payload_json, '$.backgroundOutputRead') AS acknowledged
    FROM chat_message_queue WHERE id=?`).get(queueRowId) as { acknowledged: number | null } | undefined;
  return row?.acknowledged === 1;
}
