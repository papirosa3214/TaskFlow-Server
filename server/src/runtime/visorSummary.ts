import type { QuestionPayload } from "../lib/chatQuestions.js";
import { redact, type Review, type Snapshot } from "../lib/visorReview.js";
import { postRoleNote } from "./stepNotes.js";

/** Сводка проверки для карточки: кто, что именно и на каком основании.
 *  Вопросов владельцу и остановки хода здесь нет — только след в ленте. */
export function formatVisorSummary(review: Review, snapshot: Snapshot): string {
  const { roleId, taskId, subtaskId } = snapshot.context;
  const where = [taskId ? `задача ${taskId}` : null, subtaskId ? `этап ${subtaskId}` : null]
    .filter(Boolean).join(", ") || "без карточки";
  const lines = [
    `Визор: сводка проверки хода ${roleId} (${where}); повод: ${snapshot.reason}${snapshot.at_run_end ? ", конец хода" : ""}.`,
    `Итог: ${review.summary}`,
  ];
  if (review.findings.length) {
    lines.push("Зафиксированные расхождения:");
    for (const [i, f] of review.findings.entries()) {
      lines.push(
        `${i + 1}. [${f.severity}] ${f.problem} Требование: ${f.requirement} (${f.requirement_id}). ` +
        `Основание: ${f.evidence_ids.join(", ")}. Неопределённость: ${f.uncertainty}.`,
      );
    }
  } else {
    lines.push("Явных расхождений с проверенными действиями нет; это не гарантия корректности всей работы.");
  }
  if (review.rejected.length) {
    lines.push(`Отклонено при перепроверке (оснований недостаточно): ${review.rejected.length}. Подробности — в журнале Visor.`);
  }
  return redact(lines.join("\n")).slice(0, 5000);
}

/** Сводка уходит в комментарий карточки от имени системной роли. */
export function postVisorSummary(review: Review, snapshot: Snapshot): void {
  if (!snapshot.context.taskId) return;
  postRoleNote(snapshot.context.taskId!, "system", formatVisorSummary(review, snapshot));
}

/** Суть возражения — прямо в тексте вопроса, чтобы владелец видел предмет
 *  решения в самой карточке, а не в перекрытом ею сообщении чата. */
export function visorQuestionText(review: Review, snapshot: Snapshot): string {
  const issue = review.findings[0];
  const subject = issue
    ? `${issue.problem}. Требование: ${issue.requirement}`
    : review.summary;
  const role = snapshot.context.roleId.replace(/^role_/, "");
  // «Нужно ваше решение» — не просто вежливость: эта фраза помечает строку
  // как требующую внимания, иначе служебное сообщение скрылось бы как шум.
  const text = `Визор: ${subject} (роль ${role}). Нужно ваше решение.`;
  return redact(text).slice(0, 800);
}

/** Карточка вопроса: предмет возражения в question, полная сводка в note.
 *  Метки вариантов фиксированы — по ним разбирается решение владельца. */
export function visorQuestionPayload(review: Review, snapshot: Snapshot): QuestionPayload {
  return {
    questions: [
      {
        question: visorQuestionText(review, snapshot),
        options: [
          { label: "Пропустить", description: "оставить работу как есть" },
          { label: "Остановиться и разобрать", description: "прервать ход роли" },
        ],
      },
    ],
    note: formatVisorSummary(review, snapshot),
  };
}
