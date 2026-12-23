import { Agent, request } from "undici";
import { isPlainObject, normalizeBaseUrl } from "../shared/backupInspect";
import type { AuthMode, RemoteGroup, RemoteOpenAIAccount, RemoteProxy, Sub2APIConfig } from "../shared/types";
import { sleepAbortable } from "./abortUtils";
import { emailKey, extractRemoteAccountEmails, hasEmailMismatch } from "../shared/accountIdentity";
import { MODEL_ID } from "../shared/intelligenceCheck";
import { CHECK_SHADOW_REASON, inspectCheckIdentity, type CheckAccount } from "./remoteSync";

export const OAUTH_OPERATION_KEY = "oauth_helper_operation_id";
type JsonObject = Record<string, unknown>;
type Method = "GET" | "POST" | "DELETE";

export interface HttpRequest {
  method: Method;
  url: URL;
  headers: Record<string, string>;
  body?: string;
  maxRedirections: 0;
  signal?: AbortSignal;
}

export interface HttpResponse {
  statusCode: number;
  body: string;
}

export interface HttpTransport {
  request(options: HttpRequest): Promise<HttpResponse>;
  close?(): Promise<void>;
}

export class Sub2APIError extends Error {
  override name = "Sub2APIError";
  constructor(message: string, readonly statusCode = 0, options?: ErrorOptions) {
    super(message, options);
  }
}

export class UncertainRemoteResult extends Sub2APIError {
  override name = "UncertainRemoteResult";
}

function defaultTransport(timeoutMs: number): HttpTransport {
  const dispatcher = new Agent({ connect: { timeout: Math.min(20_000, timeoutMs) }, pipelining: 0 });
  return {
    async request({ url, method, headers, body, signal }) {
      const response = await request(url, {
        method, headers, body, signal, dispatcher, idempotent: false,
        headersTimeout: timeoutMs, bodyTimeout: timeoutMs,
      });
      return { statusCode: response.statusCode, body: await response.body.text() };
    },
    close: () => dispatcher.close(),
  };
}

const connectCodes = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_PROXY", "UND_ERR_PRX_TLS", "UND_ERR_INVALID_ARG",
  "ERR_INVALID_PROTOCOL", "ERR_INVALID_URL", "UND_ERR_NOT_SUPPORTED",
]);
const transientConnectCodes = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);
const transientReadCodes = new Set([
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "ECONNRESET", "EPIPE",
  "ECONNABORTED", "ETIMEDOUT", "UND_ERR_RES_CONTENT_LENGTH_MISMATCH", "HPE_INVALID_EOF_STATE",
]);

function networkProperties(error: unknown): { code: string; phase: string; name: string } {
  const record = isPlainObject(error) ? error : {};
  const cause = isPlainObject(record.cause) ? record.cause : {};
  return {
    code: String(record.code ?? cause.code ?? ""),
    phase: String(record.phase ?? cause.phase ?? record.syscall ?? cause.syscall ?? ""),
    name: error instanceof Error ? error.name : "Error",
  };
}

function isPositiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function requireCheckAccount(account: CheckAccount) {
  if (!isPositiveId(account.id)) throw new Sub2APIError("检测账号 ID 无效。");
  if (account.checkUnavailableReason) throw new Sub2APIError(account.checkUnavailableReason);
}

// Discovery is conservative: unfamiliar IDs can still be entered manually.
// The relay's fallback catalog also advertises two shorthands for native IDs.
const nativeTextModel = /^(?:gpt-\d+(?:\.\d+|o)?(?:-(?:astra|sol|terra|luna|mini|nano|pro|codex(?:-spark|-max|-mini)?))?|o\d+(?:-mini|-pro)?|codex-auto-review)(?:-\d{4}-\d{2}-\d{2})?$/;

function checkModelId(id: string, mapping: CheckAccount["modelMapping"]): string | undefined {
  // The picker projects public keys. An unmatched key under an active mapping
  // may be a wildcard projection; never submit it as though it were native.
  const target = mapping ? mapping.get(id) : id;
  if (!target || !MODEL_ID.test(target) || !nativeTextModel.test(target)) return;
  if (target === "gpt-6") return "gpt-6-astra";
  if (target === "gpt-5.6") return "gpt-5.6-sol";
  return target;
}

function unwrap(response: HttpResponse): unknown {
  let body: unknown = null;
  try {
    body = JSON.parse(response.body);
  } catch {
    // Empty or non-JSON bodies still carry a meaningful HTTP status.
  }
  if (response.statusCode >= 400 || (isPlainObject(body) && Object.hasOwn(body, "code") && body.code !== 0)) {
    let detail = "";
    if (isPlainObject(body)) {
      for (const key of ["detail", "message", "error", "reason"]) {
        const candidate = body[key];
        if (typeof candidate === "string" && candidate.trim()) {
          detail = candidate.trim();
          break;
        }
      }
    }
    const text = response.body.trim().slice(0, 240);
    throw new Sub2APIError(detail || "HTTP " + response.statusCode + (text ? ": " + text : ""), response.statusCode);
  }
  return isPlainObject(body) && Object.hasOwn(body, "code") ? body.data ?? null : body;
}

interface ClientOptions {
  transport?: HttpTransport;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface RequestOptions {
  params?: Record<string, string | number>;
  body?: JsonObject;
  retryOnRead?: boolean;
  signal?: AbortSignal;
}

interface CreateAccountOptions {
  operationId: string;
  name: string;
  proxyId: number | null;
  concurrency: number;
  priority: number;
  groupIds: number[];
  signal?: AbortSignal;
}

interface ExchangeOptions {
  sessionId: string;
  code: string;
  state: string;
  proxyId?: number | null;
  signal?: AbortSignal;
}

export class Sub2APIClient {
  readonly baseUrl: string;
  readonly authMode: AuthMode;
  private readonly apiKey: string;
  private readonly transport: HttpTransport;
  private readonly maxRetries: number;
  private readonly sleep: NonNullable<ClientOptions["sleep"]>;

  constructor(config: Pick<Sub2APIConfig, "base_url" | "auth_mode" | "api_key">, options: ClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(config.base_url);
    this.authMode = config.auth_mode;
    this.apiKey = config.api_key.trim();
    if (!this.baseUrl) throw new Sub2APIError("Sub2API 地址不能为空");
    try {
      const url = new URL(this.baseUrl);
      if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.port === "0") throw new Error();
    } catch {
      throw new Sub2APIError("Sub2API 地址无效，请填写完整的 HTTP 或 HTTPS 地址。");
    }
    if (!this.apiKey) throw new Sub2APIError("Sub2API 管理员密钥 / Token 不能为空");
    this.transport = options.transport ?? defaultTransport(options.timeoutMs ?? 45_000);
    this.maxRetries = Math.max(1, options.maxRetries ?? 3);
    this.sleep = options.sleep ?? sleepAbortable;
  }

  async close(): Promise<void> {
    await this.transport.close?.();
  }

  private async request(method: Method, path: string, options: RequestOptions = {}): Promise<unknown> {
    const { params, body, retryOnRead = method === "GET", signal } = options;
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, String(value));
    const headers: Record<string, string> = this.authMode === "bearer" ?
      { Authorization: "Bearer " + this.apiKey } : { "x-api-key": this.apiKey };
    if (body) headers["content-type"] = "application/json";
    const attempts = retryOnRead ? this.maxRetries : 1;
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      try {
        const response = await this.transport.request({
          method, url, headers, body: body ? JSON.stringify(body) : undefined, maxRedirections: 0, signal,
        });
        if (method === "DELETE" && response.statusCode >= 300 && response.statusCode < 400) {
          throw new Sub2APIError("Sub2API 删除请求返回了重定向（HTTP " + response.statusCode + "）。", response.statusCode);
        }
        return unwrap(response);
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof Sub2APIError) {
          if (!retryOnRead && (error.statusCode >= 500 || error.statusCode === 408)) {
            throw new UncertainRemoteResult(error.message, error.statusCode, { cause: error });
          }
          throw error;
        }
        const { code, phase, name } = networkProperties(error);
        const definitelyBeforeSend = connectCodes.has(code) || ["connect", "proxy", "pre-send"].includes(phase);
        if (attempt < attempts && (
          transientConnectCodes.has(code) || transientReadCodes.has(code) || code.startsWith("HPE_") ||
          ["connect", "headers", "body", "socket", "read", "post-send"].includes(phase)
        )) {
          await this.sleep(600 * attempt, signal);
          continue;
        }
        const kind = !retryOnRead && !definitelyBeforeSend ? UncertainRemoteResult : Sub2APIError;
        throw new kind("请求 Sub2API 网络异常 (" + (code || name) + ")", 0, { cause: error });
      }
    }
  }

  private async listResource<T extends RemoteGroup | RemoteProxy>(resource: string, signal?: AbortSignal): Promise<T[]> {
    const path = "/api/v1/admin/" + resource;
    try {
      const data = await this.request("GET", path + "/all", { signal });
      if (data === null || (isPlainObject(data) && data.items === null && data.total === 0)) return [];
      if (Array.isArray(data) && data.every(isPlainObject)) return data as T[];
      if (isPlainObject(data) && Array.isArray(data.items)) {
        if (data.items.every(isPlainObject) && (data.total ?? data.items.length) === data.items.length) return data.items as T[];
      } else {
        throw new Sub2APIError(resource + " 返回了无法识别的列表。");
      }
    } catch (error) {
      if (!(error instanceof Sub2APIError) || ![404, 405].includes(error.statusCode)) throw error;
    }
    return this.listPages<T>(path, { page_size: 200 }, resource, signal);
  }

  listGroups(signal?: AbortSignal): Promise<RemoteGroup[]> {
    return this.listResource("groups", signal);
  }

  listProxies(signal?: AbortSignal): Promise<RemoteProxy[]> {
    return this.listResource("proxies", signal);
  }

  listOpenAIAccounts(search = "", pageSize = 100, signal?: AbortSignal): Promise<RemoteOpenAIAccount[]> {
    const params: Record<string, string | number> = { platform: "openai", type: "oauth", page_size: pageSize, lite: "true" };
    if (search.trim()) params.search = search.trim();
    return this.listPages("/api/v1/admin/accounts", params, "账号", signal);
  }

  private async listPages<T extends { id: number }>(
    path: string, params: Record<string, string | number>, resource: string, signal?: AbortSignal,
  ): Promise<T[]> {
    const rows = new Map<number, T>();
    let expectedTotal: number | null = null;
    let expectedPages: number | null = null;
    let expectedPageSize: number | null = null;
    for (let page = 1; page <= 10_000; page++) {
      let data: unknown;
      try {
        data = await this.request("GET", path, { params: { ...params, page }, signal });
      } catch (error) {
        if (!(error instanceof Sub2APIError)) throw error;
        throw new Sub2APIError(resource + "扫描未完成（第 " + page + " 页）：" + error.message, error.statusCode);
      }
      const invalid = () => new Sub2APIError(resource + "扫描未完成（第 " + page + " 页的分页数据异常），请重新查询。");
      const meta = isPlainObject(data) ? data : {};
      const items = isPlainObject(data) ? data.items : data;
      const reportedPage = Object.hasOwn(meta, "page") ? meta.page : page;
      const total = Object.hasOwn(meta, "total") ? meta.total : expectedTotal;
      const pages = Object.hasOwn(meta, "pages") ? meta.pages : expectedPages;
      const size: unknown = Object.hasOwn(meta, "page_size") ? meta.page_size : expectedPageSize ?? params.page_size;
      if (page === 1 && reportedPage === 1 && total === 0 && (items === null || (Array.isArray(items) && !items.length))
        && (pages === null || pages === 0 || pages === 1) && isPositiveId(size)) return [];
      if (!Array.isArray(items) || reportedPage !== page || !isPositiveId(size) || items.length > size ||
        (total !== null && total !== 0 && !isPositiveId(total)) ||
        (pages !== null && (!isPositiveId(pages) || pages < page)) ||
        (expectedTotal !== null && total !== expectedTotal) ||
        (expectedPages !== null && pages !== expectedPages) ||
        (expectedPageSize !== null && size !== expectedPageSize)) throw invalid();
      expectedTotal = total as number | null;
      expectedPages = pages as number | null;
      expectedPageSize = size;
      for (const item of items) {
        if (!isPlainObject(item) || !isPositiveId(item.id) || rows.has(item.id)) throw invalid();
        rows.set(item.id, item as T);
      }
      if (expectedTotal !== null) {
        if (rows.size > expectedTotal || (rows.size < expectedTotal && (!items.length || pages === page))) throw invalid();
        if (rows.size === expectedTotal) {
          if (expectedPages !== null && expectedPages !== page) throw invalid();
          return [...rows.values()];
        }
      } else if (expectedPages !== null) {
        if (page === expectedPages) return [...rows.values()];
        if (!items.length) throw invalid();
      } else if (items.length < size) return [...rows.values()];
    }
    throw new Sub2APIError(resource + "扫描未完成（超过分页上限），请检查 Sub2API 分页。");
  }

  static matchAccountEmail(accounts: RemoteOpenAIAccount[], email: string): RemoteOpenAIAccount | null {
    const target = emailKey(email);
    if (!target) return null;
    const matches = accounts.filter((account) => extractRemoteAccountEmails(account).has(target));
    if (matches.length > 1) {
      const candidates = matches.map((item) => "#" + item.id + " " + (item.name || "未命名")).join("、");
      throw new Sub2APIError("邮箱 " + email + " 匹配多个 OpenAI OAuth 账号：" + candidates + "。请指定目标账号 ID。", 409);
    }
    return matches[0] ?? null;
  }

  async findOpenAIAccountByEmail(email: string, signal?: AbortSignal): Promise<RemoteOpenAIAccount | null> {
    return Sub2APIClient.matchAccountEmail(await this.listOpenAIAccounts("", 200, signal), email);
  }

  async getOpenAIAccount(accountId: number, signal?: AbortSignal): Promise<RemoteOpenAIAccount> {
    const data = await this.request("GET", "/api/v1/admin/accounts/" + accountId, { signal });
    if (!isPlainObject(data) || data.id !== accountId || data.platform !== "openai" || data.type !== "oauth") {
      throw new Sub2APIError("目标 #" + accountId + " 的 ID、平台或类型不符，需要 OpenAI OAuth 账号。");
    }
    return data as RemoteOpenAIAccount;
  }

  async listCheckModels(account: CheckAccount, signal: AbortSignal): Promise<string[]> {
    requireCheckAccount(account);
    const data = await this.request("GET", `/api/v1/admin/accounts/${account.id}/models`, { signal });
    if (!Array.isArray(data)) throw new Sub2APIError("中转站未返回有效的模型列表。");
    const models = new Set<string>();
    for (const item of data) {
      const id = isPlainObject(item) ? item.id : item;
      if (typeof id !== "string") continue;
      const native = checkModelId(id, account.modelMapping);
      if (native) models.add(native);
    }
    return [...models];
  }

  async getCheckSession(account: CheckAccount, signal: AbortSignal) {
    requireCheckAccount(account);
    const url = new URL(this.baseUrl);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      throw new Sub2APIError("读取检测凭据需要 HTTPS 或本机回环地址。");
    }
    // The account detail endpoint redacts access tokens. Scope the administrator
    // export to one synced ID; never request proxy credentials or cache the export.
    let data: unknown;
    try {
      data = await this.request("GET", "/api/v1/admin/accounts/data", {
        params: { ids: account.id, include_proxies: "false" }, retryOnRead: false, signal,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Sub2APIError)) throw error;
      const status = error.statusCode;
      const hint = status === 401 || status === 403 ? "请检查管理员导出权限及二次验证状态。" : "请检查中转站连接与版本。";
      throw new Sub2APIError(`无法读取所选账号的检测凭据。${hint}`, status);
    }
    if (isPlainObject(data) && isPositiveId(data.skipped_shadows)) throw new Sub2APIError(CHECK_SHADOW_REASON);
    const accounts = isPlainObject(data) ? data.accounts : null;
    const item: unknown = Array.isArray(accounts) && accounts.length === 1 ? accounts[0] : null;
    // Official exports omit the numeric ID. Require every known identity field
    // to agree, including sources hidden by the display email's precedence.
    const mismatch = "中转站未返回唯一匹配的 OpenAI OAuth 账号，请重新同步后再试。";
    if (!isPlainObject(item) || item.platform !== "openai" || item.type !== "oauth" ||
        (item.id !== undefined && item.id !== account.id)) throw new Sub2APIError(mismatch);
    const remote = item as RemoteOpenAIAccount;
    const emails = extractRemoteAccountEmails(remote);
    const { checkUnavailableReason } = inspectCheckIdentity(remote, emails);
    if (checkUnavailableReason) throw new Sub2APIError(checkUnavailableReason);
    if ((account.name !== undefined && item.name !== account.name) ||
        (account.email && (!emails.size || hasEmailMismatch(emails, emailKey(account.email))))) {
      throw new Sub2APIError(mismatch);
    }
    // An extra field can expose a conflict, but cannot stand in for a missing
    // credential identity or provide the session's ChatGPT-Account-ID header.
    const credentials = isPlainObject(item.credentials) ? item.credentials : {};
    if (account.workspace && Object.entries(account.workspace).some(([key, value]) => {
      const actual = credentials[key];
      return typeof actual !== "string" || actual.trim() !== value;
    })) {
      throw new Sub2APIError("导出账号的用户或工作区身份不符或缺失，请重新同步后再试。");
    }
    const token = credentials.access_token;
    if (typeof token !== "string" || !token.trim()) {
      throw new Sub2APIError("该账号没有可用的 OAuth 访问令牌，请重新登录后再试。");
    }
    return {
      accessToken: token.trim(),
      chatgptAccountId: typeof credentials.chatgpt_account_id === "string" ? credentials.chatgpt_account_id.trim() : "",
    };
  }

  async deleteOpenAIAccount(accountId: number, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.request("DELETE", "/api/v1/admin/accounts/" + accountId, { signal });
      return true;
    } catch (error) {
      if (error instanceof Sub2APIError && error.statusCode === 404) return false;
      throw error;
    }
  }

  async generateOpenAIAuthUrl(proxyId?: number | null, redirectUri = "", signal?: AbortSignal):
    Promise<{ auth_url: string; session_id: string; state: string }> {
    const body: JsonObject = {};
    if (proxyId != null) body.proxy_id = proxyId;
    if (redirectUri.trim()) body.redirect_uri = redirectUri.trim();
    // Generating a new login challenge is safe to retry before the user authorizes it.
    const data = await this.request("POST", "/api/v1/admin/openai/generate-auth-url", { body, retryOnRead: true, signal });
    if (!isPlainObject(data) || typeof data.auth_url !== "string" || !data.auth_url || !data.session_id) {
      throw new Sub2APIError("Sub2API 返回的授权 URL 数据格式无效");
    }
    const parsed = URL.parse(data.auth_url);
    if (!parsed || !["http:", "https:"].includes(parsed.protocol)) {
      throw new Sub2APIError("Sub2API 返回的授权 URL 数据格式无效");
    }
    const state = parsed.searchParams.getAll("state").find(Boolean);
    if (!state) throw new Sub2APIError("Sub2API 返回的 auth_url 中缺少 state 参数");
    return { auth_url: data.auth_url, session_id: String(data.session_id), state };
  }

  private exchangePayload({ sessionId, code, state, proxyId }: ExchangeOptions): JsonObject {
    const body: JsonObject = { session_id: sessionId, code: code.trim(), state: state.trim() };
    if (proxyId != null) body.proxy_id = proxyId;
    return body;
  }

  async exchangeOpenAICode(options: ExchangeOptions): Promise<JsonObject> {
    const data = await this.request("POST", "/api/v1/admin/openai/exchange-code", {
      body: this.exchangePayload(options), signal: options.signal,
    });
    if (!isPlainObject(data) || !data.access_token) {
      throw new UncertainRemoteResult("Sub2API 兑换回执无效，无法确认授权码是否已被使用。");
    }
    return data;
  }

  static buildCredentials(tokens: JsonObject): JsonObject {
    const credentials: JsonObject = {};
    if (tokens.access_token) credentials.access_token = tokens.access_token;
    const expiry = tokens.expires_at;
    if (typeof expiry === "number" && expiry > 0) {
      credentials.expires_at = new Date(Math.trunc(expiry) * 1000).toISOString().replace(".000Z", "Z");
    } else if (typeof expiry === "string" && expiry.trim()) credentials.expires_at = expiry.trim();
    for (const key of [
      "refresh_token", "id_token", "email", "chatgpt_account_id", "chatgpt_user_id", "organization_id",
      "plan_type", "subscription_expires_at", "client_id",
    ]) {
      const val = tokens[key];
      if (typeof val === "string") {
        if (val.trim()) credentials[key] = val.trim();
      } else if (val != null) credentials[key] = val;
    }
    return credentials;
  }

  static buildExtraInfo(tokens: JsonObject): Record<string, string> | null {
    const extra: Record<string, string> = {};
    for (const key of ["email", "name", "privacy_mode"]) {
      const val = tokens[key];
      if (typeof val === "string" && val.trim()) extra[key] = val.trim();
    }
    return Object.keys(extra).length ? extra : null;
  }

  async applyOAuthCredentials(accountId: number, tokens: JsonObject, options: {
    enableSchedulable?: boolean; operationId?: string; signal?: AbortSignal;
  } = {}): Promise<JsonObject> {
    const { enableSchedulable = true, operationId = "", signal } = options;
    const extra = Sub2APIClient.buildExtraInfo(tokens) ?? {};
    if (operationId) extra[OAUTH_OPERATION_KEY] = operationId;
    const body: JsonObject = { type: "oauth", credentials: Sub2APIClient.buildCredentials(tokens) };
    if (Object.keys(extra).length) body.extra = extra;
    const data = await this.request("POST", "/api/v1/admin/accounts/" + accountId + "/apply-oauth-credentials", { body, signal });
    if (operationId && (!isPlainObject(data) || data.id !== accountId)) {
      throw new UncertainRemoteResult("Sub2API 更新回执缺少预期账号 ID。");
    }
    const result = isPlainObject(data) ? data : { id: accountId };
    if (enableSchedulable) {
      try {
        return await this.enableAccountScheduling(accountId, signal);
      } catch (error) {
        if (!(error instanceof Sub2APIError)) throw error;
        result._schedulable_warning = error.message;
      }
    }
    return result;
  }

  async enableAccountScheduling(accountId: number, signal?: AbortSignal): Promise<JsonObject> {
    const data = await this.request("POST", "/api/v1/admin/accounts/" + accountId + "/schedulable", {
      body: { schedulable: true }, signal,
    });
    if (!isPlainObject(data) || data.id !== accountId || data.schedulable !== true) {
      throw new Sub2APIError("Sub2API 尚未确认开启调度。");
    }
    return data;
  }

  async createOpenAIAccount(tokens: JsonObject, options: CreateAccountOptions): Promise<number> {
    const { operationId, name, proxyId, concurrency, priority, groupIds, signal } = options;
    const extra = { ...Sub2APIClient.buildExtraInfo(tokens), [OAUTH_OPERATION_KEY]: operationId };
    const body: JsonObject = {
      name, platform: "openai", type: "oauth", credentials: Sub2APIClient.buildCredentials(tokens),
      extra, concurrency, priority, group_ids: groupIds,
    };
    if (proxyId != null) body.proxy_id = proxyId;
    const data = await this.request("POST", "/api/v1/admin/accounts", { body, signal });
    if (!isPlainObject(data) || !isPositiveId(data.id)) {
      throw new UncertainRemoteResult("Sub2API 创建回执缺少有效账号 ID。");
    }
    return data.id;
  }

  async createAccountFromOAuth(options: ExchangeOptions & {
    name?: string; concurrency?: number; priority?: number; groupIds?: number[];
  }): Promise<JsonObject> {
    const { name = "", concurrency = 3, priority = 50, groupIds = [] } = options;
    const body = { ...this.exchangePayload(options), concurrency, priority, group_ids: [...groupIds] };
    const data = await this.request("POST", "/api/v1/admin/openai/create-from-oauth", {
      body: name.trim() ? { ...body, name: name.trim() } : body,
      signal: options.signal,
    });
    return isPlainObject(data) ? data : {};
  }
}
