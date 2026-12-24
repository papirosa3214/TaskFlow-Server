// Страж «факт без источника» (владелец 03.12.2026).
//
// Разбор 03.12.2026, чат «Секретарь»: на вопрос «как дёрнуть установку на
// iPhone» роль придумала адрес `POST http://192.0.2.110:3001/api/infra/
// installer/run` — такого маршрута в сервере нет — а потом, получив отповедь,
// ответила «не знаю», хотя ответ лежал в launchd на Mac. Правило владельца
// 30.11.2026 («рядом с фактом — ссылка на источник») этого не поймало: ответ
// был гладким, ссылка на источник отсутствовала, а проверялось только глазами
// владельца.
//
// Сторож смотрит на ФИНАЛЬНЫЙ текст ответа и на результаты инструментов ЭТОГО
// ЖЕ хода. Если в ответе есть «машинный» факт — IP-адрес, `host:port`, имя
// launchd-метки, systemd-юнита или pid-файла — и ни разу не упомянут ни путь,
// ни имя файла, который в этом ходе читали, значит факт взят не из проверки.
// Тогда в тот же ход уходит подсказка: назови файл и строку либо скажи, что
// не проверял.
//
// Это не блокировка и не правка ответа: роль получает указание и решает сама
// (как у остальных сторожей — thrashGuard, memoryConsultationGuard).

export interface FactClaimEvent {
  /** Что за факт найден: `ip`, `host:port`, `label`, `unit`. */
  kind: string;
  /** Сам фрагмент — для текста подсказки. */
  token: string;
}

/** Машинные факты, которые нельзя вывести из головы: их либо читали, либо нет. */
const CLAIM_PATTERNS: Array<{ kind: string; re: RegExp }> = [
  // IPv4 с портом и без; локальные адреса считаются тоже — именно на них
  // чаще всего и выдумывают эндпоинт.
  { kind: "ip", re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g },
  // host:port, включая имена без домена (localhost:3001, mac:8791).
  // Последний «хост» обязан содержать букву: «12:26», «19:59» — это время, а
  // не адрес (ложные срабатывания 07.12.2026). localhost:3001 и mac:8791 ловятся.
  { kind: "host:port", re: /\b(?:(?:\d{1,3}\.){3}\d{1,3}|(?=[a-z0-9.-]*[a-z])[a-z0-9][a-z0-9.-]*):\d{2,5}\b/gi },
  // Метки launchd и имена systemd-юнитов: com.maksim.app-installer,
  // taskflow-server.service.
  { kind: "label", re: /\bcom\.[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi },
  { kind: "unit", re: /\b[a-z0-9][a-z0-9-]+\.(?:service|socket|timer|plist)\b/gi },
];

/** Что в ответе выглядит как ссылка на источник: путь, файл, строка, note://. */
const SOURCE_MARKERS = [
  /(?:^|\s)(?:~|\/)[\w@%+.,/\\-]+/i, // /path/to/file, ~/taskflow/...
  /\b[\w.-]+\.(?:ts|tsx|js|mjs|py|sh|md|json|plist|db|log|swift|yml|yaml)\b/i,
  /note:\/\/[0-9a-f-]{8,}/i,
  /\bстрок[аи]\s+\d+/i,
  /\bline\s+\d+/i,
];

/** Ссылка-URL засчитывается, только если она НЕ тот самый адрес, который
 *  назван фактом: иначе выдуманный `http://10.0.0.5:8080/run` сам себе
 *  источник (разбор 03.12.2026 — именно так выдуманный эндпоинт и прошёл бы). */
function hasExternalSourceUrl(text: string, claimed: string[]): boolean {
  for (const match of text.matchAll(/https?:\/\/[^\s)]+/gi)) {
    const url = match[0].toLowerCase();
    if (!claimed.some((token) => url.includes(token.toLowerCase()))) return true;
  }
  return false;
}

/** Инструменты, чьи результаты считаются проверкой: имя + его аргументы. */
const PROBE_TOOLS = new Set([
  "read", "grep", "find", "ls", "bash", "host_bash",
  "taskflow_host_bash", "taskflow_read_file", "taskflow_roles_read",
]);

export interface FactClaimState {
  /** Что реально читали в этом ходе: пути, имена файлов, метки и адреса. */
  probed: Set<string>;
  /** Сколько подсказок уже отдано за ход. */
  nudged: number;
}

export const FACT_CLAIM_MAX_NUDGES = 1;

export function newFactClaimState(): FactClaimState {
  return { probed: new Set<string>(), nudged: 0 };
}

/** Запоминаем, что роль проверила: аргументы и текст результата чтения. */
export function observeProbe(state: FactClaimState, toolName: string, args: unknown, result: unknown): void {
  const name = toolName.trim().toLowerCase();
  if (!PROBE_TOOLS.has(name)) return;
  const text = `${stringify(args)}\n${stringify(result)}`;
  for (const token of tokensOf(text)) state.probed.add(token.toLowerCase());
  for (const path of text.match(/(?:^|\s)(?:~|\/)[\w@%+.,/\\-]+/g) ?? []) {
    state.probed.add(path.trim().toLowerCase());
  }
  for (const file of text.match(/\b[\w.-]+\.(?:ts|tsx|js|mjs|py|sh|md|json|plist|db|log|swift|yml|yaml)\b/gi) ?? []) {
    state.probed.add(file.toLowerCase());
  }
}

/** Какие машинные факты в тексте ответа ничем не подтверждены в этом ходе. */
export function unsourcedClaims(text: string, state: FactClaimState): FactClaimEvent[] {
  if (!text.trim()) return [];
  const claims = new Map<string, FactClaimEvent>();
  for (const { kind, re } of CLAIM_PATTERNS) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const token = match[0];
      if (state.probed.has(token.toLowerCase())) continue;
      if (!claims.has(token.toLowerCase())) claims.set(token.toLowerCase(), { kind, token });
    }
  }
  if (claims.size === 0) return [];
  // Ссылка на источник в самом ответе снимает вопрос: роль назвала, откуда
  // факт, даже если чтение было раньше (или это её собственный прошлый вывод).
  const claimed = [...claims.keys()];
  if (SOURCE_MARKERS.some((re) => re.test(text))) return [];
  if (hasExternalSourceUrl(text, claimed)) return [];
  return [...claims.values()].slice(0, 3);
}

/** Подсказка в ход; null — ответ чистый или лимит подсказок исчерпан. */
export function factClaimNudge(text: string, state: FactClaimState): string | null {
  if (state.nudged >= FACT_CLAIM_MAX_NUDGES) return null;
  const claims = unsourcedClaims(text, state);
  if (claims.length === 0) return null;
  state.nudged += 1;
  const list = claims.map((c) => `«${c.token}» (${c.kind})`).join(", ");
  return [
    `В ответе машинный факт без проверки: ${list}.`,
    "Такого в этом ходе ты не читал. Назови файл и строку, откуда он взят, или прямо скажи, что не проверял / не знаешь.",
    "Адреса, порты и метки служб из головы не называть.",
  ].join(" ");
}

function stringify(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function tokensOf(text: string): string[] {
  const tokens: string[] = [];
  for (const { re } of CLAIM_PATTERNS) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) tokens.push(match[0]);
  }
  return tokens;
}
