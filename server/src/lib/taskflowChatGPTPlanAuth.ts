import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type JsonWebKeyInput } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const directScope = 'chatgpt.tokens.use.direct';
const scopes = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', directScope];
const nonce = () => randomBytes(32).toString('base64url');
const clientPattern = /^oaiapp_[A-Za-z0-9_-]+$/;
const hasPlan = (s: string[]) => s.includes(directScope) && s.includes('resource.invoke');
type Attempt = { state: string; nonce: string; verifier: string; callback: string; expires: number; subject?: string; clientId?: string };
type Account = { subject: string; clientId: string; access: string; refresh: string; expiresAt: number; scopes: string[] };
type Token = { access_token?: string; id_token?: string; refresh_token?: string; expires_in?: number; scope?: string };

export function planAuthBoundary(configuredHost: string | undefined, host: string | undefined, client: string | undefined, protocol: unknown): boolean {
  if (!configuredHost || !/^[a-z0-9.-]+\.ts\.net(?::\d{1,5})?$/.test(configuredHost)) return false;
  return host === configuredHost && protocol === 'https' && (client === '127.0.0.1' || client === '::1' || client === '::ffff:127.0.0.1');
}

function equal(a: string, b: unknown): boolean {
  if (typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class TaskFlowChatGPTPlanAuth {
  private pending: Attempt | undefined;
  private refresh: Promise<Account> | undefined;
  private finishing = false;
  private catalogue?: { subject: string; models: string[]; expiresAt: number };
  private loadingCatalogue?: Promise<string[]>;
  constructor(private readonly dir: string, private readonly http: typeof fetch = fetch) {
    if (!isAbsolute(dir)) throw new Error('Путь хранилища должен быть абсолютным');
  }

  private async account(): Promise<Account | undefined> {
    try { return JSON.parse(await readFile(join(this.dir, 'account.json'), 'utf8')) as Account; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
  }

  async connected(): Promise<boolean> {
    const a = await this.account();
    return !!a?.refresh && hasPlan(a.scopes);
  }

  private async write(a: Account): Promise<void> {
    const temp = join(this.dir, 'account-' + randomUUID() + '.tmp');
    try {
      await writeFile(temp, JSON.stringify(a), { mode: 0o600, flag: 'wx' });
      await rename(temp, join(this.dir, 'account.json'));
    } finally { await rm(temp, { force: true }); }
  }

  async start(port: unknown) {
    if (this.finishing || this.refresh) throw new Error('Вход или обновление сессии уже идёт');
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Некорректный порт возврата');
    const account = await this.account();
    const hostFile = join(this.dir, 'host-id');
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(hostFile, 'urn:uuid:' + randomUUID(), { flag: 'wx', mode: 0o600 })
      .catch(e => { if (e.code !== 'EEXIST') throw e; });
    const hostId = (await readFile(hostFile, 'utf8')).trim();
    if (!/^urn:uuid:[0-9a-f-]{36}$/i.test(hostId)) throw new Error('Некорректный идентификатор установки');
    const a: Attempt = { state: nonce(), nonce: nonce(), verifier: nonce(), expires: Date.now() + 10 * 60_000,
      callback: 'http://127.0.0.1:' + port + '/api/auth/callback', subject: account?.subject, clientId: account?.clientId };
    const url = new URL(issuer + '/api/accounts/authorize');
    url.search = new URLSearchParams({
      client_id: a.clientId ?? 'dynamic_agent_client', ...(!a.clientId ? { agent_name_hint: 'TaskFlow' } : {}),
      ext_agent_host_id: hostId, response_type: 'code', redirect_uri: a.callback, scope: scopes.join(' '),
      resource, state: a.state, nonce: a.nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(a.verifier).digest('base64url'),
    }).toString();
    this.pending = a;
    return { url: url.toString(), state: a.state };
  }

  private async exchange(fields: Record<string, string>) {
    const r = await this.http(issuer + '/api/accounts/oauth/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...fields, resource }), redirect: 'error', signal: AbortSignal.timeout(12_000),
    });
    if (!r.ok) throw new Error('OpenAI отклонил запрос авторизации (HTTP ' + r.status + ')');
    const t = await r.json() as Token;
    if (typeof t.access_token !== 'string' || !t.access_token || typeof t.expires_in !== 'number' ||
        !Number.isFinite(t.expires_in) || t.expires_in <= 0) throw new Error('OpenAI не выдал действующую сессию');
    return { ...t, access_token: t.access_token, expires_in: t.expires_in };
  }

  private async subject(idToken: string, a: Attempt, clientId: string): Promise<string> {
    const parts = idToken.split('.');
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) throw new Error('Неверные данные входа');
    const [head, body, signature] = parts;
    const h = JSON.parse(Buffer.from(head, 'base64url').toString());
    if (h.alg !== 'RS256' || typeof h.kid !== 'string') throw new Error('Неверный ключ OpenAI');
    const r = await this.http(issuer + '/.well-known/jwks.json', { redirect: 'error', signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error('Не удалось проверить подпись OpenAI');
    const jwk = (await r.json() as { keys: (JsonWebKeyInput['key'] & { kid?: string })[] }).keys.find(k => k.kid === h.kid && k.kty === 'RSA');
    if (!jwk || !verify('RSA-SHA256', Buffer.from(head + '.' + body),
      createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'))) throw new Error('Неверная подпись OpenAI');
    const c = JSON.parse(Buffer.from(body, 'base64url').toString());
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (c.iss !== issuer || !aud.includes(clientId) || (aud.length > 1 && c.azp !== clientId) ||
        !Number.isFinite(c.exp) || c.exp * 1000 <= Date.now() || !equal(a.nonce, c.nonce) ||
        typeof c.sub !== 'string' || !c.sub || (a.subject && !equal(a.subject, c.sub))) throw new Error('Вход не соответствует запросу TaskFlow');
    return c.sub;
  }

  async finish(values: { state?: unknown; code?: unknown; clientId?: unknown; error?: unknown }) {
    if (this.finishing || this.refresh) throw new Error('Вход или обновление сессии уже идёт');
    const a = this.pending;
    if (!a || a.expires <= Date.now() || !equal(a.state, values.state)) throw new Error('Запрос входа устарел или не совпадает');
    this.pending = undefined;
    if (values.error || typeof values.code !== 'string' || !values.code || values.code.length > 4096) throw new Error('Вход через ChatGPT не завершён');
    const clientId = values.clientId ?? a.clientId;
    if (typeof clientId !== 'string' || !clientPattern.test(clientId) || (a.clientId && !equal(a.clientId, clientId))) throw new Error('Неверный идентификатор подключения');
    this.finishing = true;
    try {
      const t = await this.exchange({ grant_type: 'authorization_code', client_id: clientId, code: values.code,
        code_verifier: a.verifier, redirect_uri: a.callback });
      const granted = typeof t.scope === 'string' ? t.scope.split(/\s+/) : [];
      if (!hasPlan(granted) || typeof t.refresh_token !== 'string' || !t.refresh_token || typeof t.id_token !== 'string')
        throw new Error('Подписка не разрешила доступ к моделям ChatGPT');
      const subject = await this.subject(t.id_token, a, clientId);
      await this.write({ subject, clientId, access: t.access_token, refresh: t.refresh_token, expiresAt: Date.now() + 1000 * t.expires_in, scopes: granted });
      this.catalogue = undefined;
    } finally { this.finishing = false; }
  }

  private async validAccount(): Promise<Account> {
    if (this.finishing) throw new Error('Вход уже идёт');
    const a = await this.account();
    if (!a?.refresh || !hasPlan(a.scopes)) throw new Error('Сначала войдите через ChatGPT');
    if (a.expiresAt > Date.now() + 60_000) return a;
    if (!this.refresh) this.refresh = this.exchange({grant_type:'refresh_token',client_id:a.clientId,refresh_token:a.refresh}).then(async t => {
      const current = await this.account();
      if (current?.refresh !== a.refresh) throw new Error('Подключение было изменено');
      const granted = typeof t.scope === 'string' ? t.scope.split(/\s+/) : a.scopes;
      if (!hasPlan(granted)) throw new Error('Подписка больше не разрешает доступ');
      const next = { ...a, access:t.access_token, refresh:t.refresh_token || a.refresh, scopes:granted, expiresAt:Date.now()+1000*t.expires_in };
      await this.write(next);
      return next;
    }).finally(() => { this.refresh = undefined; });
    return this.refresh;
  }

  async modelIDs(): Promise<string[]> {
    const a = await this.validAccount();
    if (this.catalogue?.subject === a.subject && this.catalogue.expiresAt > Date.now()) return this.catalogue.models;
    if (!this.loadingCatalogue) this.loadingCatalogue = (async () => {
      const r = await this.http(resource + '/models', { headers: { authorization: 'Bearer ' + a.access },
        signal: AbortSignal.timeout(7000), redirect: 'error' });
      if (!r.ok) throw new Error('Каталог подписки недоступен (HTTP ' + r.status + ')');
      const body = await r.json() as { models?: { visibility?: string; slug?: string }[] };
      if (!Array.isArray(body.models)) throw new Error('OpenAI не вернул каталог подписки');
      const models = [...new Set(body.models.filter(m => m.visibility === 'list' && typeof m.slug === 'string').map(m => m.slug!))];
      this.catalogue = { subject:a.subject, models, expiresAt:Date.now()+120_000 };
      return models;
    })().finally(() => { this.loadingCatalogue = undefined; });
    return this.loadingCatalogue;
  }

  async modelCount(): Promise<number> { return (await this.modelIDs()).length; }

  /** Only the narrowly pinned upstream Responses fetch gets the plan token. */
  async responsesFetch(input: RequestInfo | URL, init?: RequestInit, outbound: typeof fetch = fetch): Promise<Response> {
    const req = new Request(input, init);
    if (req.url !== resource + '/responses' || req.method !== 'POST') throw new Error('Неверный адрес запроса подписки');
    const a = await this.validAccount();
    const headers = new Headers(req.headers);
    headers.set('Authorization', 'Bearer ' + a.access);
    headers.delete('Cookie');
    const result = await outbound(new Request(req, {headers,redirect:'error',credentials:'omit'}));
    if (result.headers.get('content-type')?.toLowerCase().includes('text/html')) {
      if (result.body) void result.body.cancel().catch(() => undefined);
      return Response.json({error:{message:'OpenAI вернул HTML вместо ответа подписки (HTTP ' + result.status + '). Причина отказа не указана.',
        type:'chatgpt_plan_unexpected_html'}},{status:result.ok ? 502 : result.status});
    }
    return result;
  }
}

let configured: { dir: string; value: TaskFlowChatGPTPlanAuth } | undefined;
export function configuredTaskFlowChatGPTPlanAuth(): TaskFlowChatGPTPlanAuth | null {
  const dir = process.env.TASKFLOW_CHATGPT_PLAN_STATE_DIR;
  const host = process.env.TASKFLOW_CHATGPT_PLAN_TLS_HOST;
  if (!dir || !isAbsolute(dir) || !host || !planAuthBoundary(host,host,'127.0.0.1','https')) return null;
  if (configured?.dir !== dir) configured = {dir,value:new TaskFlowChatGPTPlanAuth(dir,(input,init)=>fetch(input,init))};
  return configured.value;
}
