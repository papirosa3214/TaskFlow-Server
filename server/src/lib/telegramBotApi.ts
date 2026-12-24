import { EnvHttpProxyAgent, type Dispatcher } from "undici";

/**
 * Bot API Telegram — единственное место сервера, где токен уходит на
 * api.telegram.org. Прямого доступа с .110 нет, поэтому идём через прокси
 * окружения (память 394bf0e9): без него getMe падает по таймауту.
 */
let proxyDispatcher: EnvHttpProxyAgent | undefined;

function proxyDispatcherFor(): Dispatcher | undefined {
  if (!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)) return undefined;
  if (!proxyDispatcher) {
    try { proxyDispatcher = new EnvHttpProxyAgent(); } catch { return undefined; }
  }
  return proxyDispatcher;
}

export type TelegramMe = { id: number; username?: string; first_name?: string };

export async function telegramGetMe(token: string): Promise<{ ok: true; me: TelegramMe } | { ok: false; error: "invalid_token" | "telegram_unreachable" }> {
  const base = String(process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/+$/, "");
  try {
    const response = await fetch(`${base}/bot${token}/getMe`, {
      signal: AbortSignal.timeout(15_000),
      dispatcher: proxyDispatcherFor(),
    } as RequestInit);
    if (response.status === 401 || response.status === 404) return { ok: false, error: "invalid_token" };
    if (!response.ok) return { ok: false, error: "telegram_unreachable" };
    const data = (await response.json()) as { ok?: boolean; result?: TelegramMe; description?: string };
    if (!data.ok || !data.result?.id) return { ok: false, error: "invalid_token" };
    return { ok: true, me: data.result };
  } catch {
    return { ok: false, error: "telegram_unreachable" };
  }
}
