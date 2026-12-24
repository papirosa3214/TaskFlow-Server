/** Подсказка роли при неверном адресате: что вызвать и кого можно позвать. */
export const TEAM_READ_HINT = "Вызови taskflow_team_read, чтобы увидеть команду.";

export function formatRoleList(items: Array<{ role_key?: string | null; name?: string | null }>): string {
  const rows = items
    .filter((i) => i.role_key)
    .map((i) => (i.name ? `${i.role_key} (${i.name})` : String(i.role_key)));
  return rows.length ? rows.join(", ") : "ролей нет";
}

export function unknownAddresseeMessage(
  asked: string,
  items: Array<{ role_key?: string | null; name?: string | null }>,
): string {
  const who = asked ? `Адресат «${asked}» не найден.` : "Адресат не найден.";
  return `${who} ${TEAM_READ_HINT} Доступные role_key: ${formatRoleList(items)}.`;
}
