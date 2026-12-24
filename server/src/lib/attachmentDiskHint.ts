import path from "node:path";

/** Строка вложения из таблицы attachments: исходное имя и имя на диске. */
export type AttachmentRow = { file_name: string; stored_name: string };

/**
 * Хук на вложения в сообщении чата (владелец, 21.11.2026): во фразу хода
 * попадают готовые пути к файлам на диске и указание читать их через read
 * и смотреть память роли — чтобы роль не искала путь поиском заново.
 * Пустой список → пустая строка (блок просто не добавляется).
 */
export function attachmentDiskHint(rows: AttachmentRow[], uploadDir: string): string {
  if (rows.length === 0) return "";
  const names = rows.map((r) => r.file_name).join(", ");
  const files = rows
    .map((r) => `- ${r.file_name} → ${path.join(uploadDir, r.stored_name)}`)
    .join("\n");
  return (
    `\n[вложения: ${names}]` +
    `\nФайлы на диске:\n${files}` +
    `\nЧитай вложения инструментом read по этим путям (изображения поддерживаются); где лежат вложения чата, записано в памяти роли.`
  );
}
