import { describe, expect, it, vi } from "vitest";
import {
  OAUTH_OPERATION_KEY, Sub2APIClient, Sub2APIError, UncertainRemoteResult, type HttpRequest, type HttpResponse,
} from "../../src/main/sub2apiClient";
import type { RemoteOpenAIAccount } from "../../src/shared/types";
import { config, deferred, email } from "./fixtures";

const ok = (data: unknown): HttpResponse => ({ statusCode: 200, body: JSON.stringify({ code: 0, data }) });
const account = (id: number, address = email) => ({
  id, platform: "openai", type: "oauth", name: "Custom", credentials: { email: address },
});
const fault = (code: string, phase?: string) => Object.assign(new Error("transport"), { code, phase });
const create = { operationId: "operation", name: "Custom", proxyId: 31, groupIds: [2], concurrency: 0, priority: 50 };
const tokens = { access_token: "token", refresh_token: " refresh ", id_token: "", email, expires_at: 1_700_000_000 };

function setup(implementation: (request: HttpRequest) => HttpResponse | Promise<HttpResponse>, bearer = false) {
  const request = vi.fn(async (options: HttpRequest) => implementation(options));
  const sleep = vi.fn(async () => {});
  const client = new Sub2APIClient({ ...config, auth_mode: bearer ? "bearer" : "api_key" }, { transport: { request }, sleep });
  return { client, request, sleep };
}

it.each(["javascript:alert(1)?state=s", "file:///oauth?state=s", "ftp://example.com/oauth?state=s", "invalid"])
  ("rejects invalid authorization URL %s", async (auth_url) => {
    const { client } = setup(() => ok({ auth_url, session_id: "session" }));
    await expect(client.generateOpenAIAuthUrl()).rejects.toMatchObject({
      constructor: Sub2APIError, message: "Sub2API 返回的授权 URL 数据格式无效",
    });
  });

it("calls each admin API with normalized parameters and expected authorization", async () => {
  const { client, request } = setup(({ url, method, body }) => {
    const path = url.pathname;
    if (path.endsWith("/groups/all")) return ok([{ id: 2, name: "Default" }]);
    if (path.endsWith("/proxies/all")) return ok([{ id: 31 }]);
    if (path.endsWith("/generate-auth-url")) {
      expect(JSON.parse(body!)).toEqual({ redirect_uri: "https://localhost/cb", proxy_id: 31 });
      return ok({ auth_url: "https://auth.openai.com/authorize?state=s", session_id: "session" });
    }
    if (path.endsWith("/exchange-code")) {
      expect(JSON.parse(body!)).toEqual({ session_id: "session", code: "c", state: "s", proxy_id: 31 });
      return ok(tokens);
    }
    if (path.endsWith("/apply-oauth-credentials")) {
      expect(JSON.parse(body!)).toEqual({
        type: "oauth", credentials: { access_token: "token", refresh_token: "refresh", email, expires_at: "2023-11-14T22:13:20Z" },
        extra: { email, [OAUTH_OPERATION_KEY]: "operation" },
      });
      return ok(account(7));
    }
    if (path.endsWith("/schedulable")) return ok({ id: 7, schedulable: true });
    if (path.endsWith("/create-from-oauth")) {
      expect(JSON.parse(body!)).toEqual({ session_id: "session", code: "c", state: "s", name: "new", concurrency: 3, priority: 50, group_ids: [] });
      return ok(account(8));
    }
    if (method === "POST" && path.endsWith("/accounts")) {
      expect(JSON.parse(body!)).toMatchObject({
        name: "Custom", proxy_id: 31, group_ids: [2], concurrency: 0, extra: { [OAUTH_OPERATION_KEY]: "operation" },
      });
      return ok(account(8));
    }
    if (method === "GET" && path.endsWith("/accounts")) {
      expect(Object.fromEntries(url.searchParams)).toEqual({
        platform: "openai", type: "oauth", search: "matched", lite: "true", page: "1", page_size: "100",
      });
      return ok({ items: [account(7)], total: 1 });
    }
    if (method === "DELETE") return { statusCode: 204, body: "" };
    return ok(account(7));
  }, true);
  expect(await client.listGroups()).toHaveLength(1);
  expect(await client.listProxies()).toHaveLength(1);
  expect(await client.listOpenAIAccounts(" matched ")).toEqual([account(7)]);
  expect(await client.getOpenAIAccount(7)).toEqual(account(7));
  expect(await client.generateOpenAIAuthUrl(31, " https://localhost/cb ")).toMatchObject({ state: "s" });
  expect(await client.exchangeOpenAICode({ sessionId: "session", code: " c ", state: " s ", proxyId: 31 })).toEqual(tokens);
  expect(await client.applyOAuthCredentials(7, tokens, { operationId: "operation" })).toEqual({ id: 7, schedulable: true });
  expect(await client.createOpenAIAccount(tokens, create)).toBe(8);
  expect(await client.createAccountFromOAuth({ sessionId: "session", code: "c", state: "s", name: " new " })).toEqual(account(8));
  expect(await client.deleteOpenAIAccount(7)).toBe(true);
  expect(request.mock.calls.every(([call]) => call.headers.Authorization === "Bearer test-admin")).toBe(true);
});

it.each([404, 405])("falls back from /all on HTTP %s", async (statusCode) => {
  const { client, request } = setup(({ url }) => url.pathname.endsWith("/all") ? { statusCode, body: "" } :
    ok({ items: [{ id: 1 }], total: 1, page: 1, pages: 1 }));
  expect(await client.listGroups()).toEqual([{ id: 1 }]);
  expect(request.mock.calls.map(([call]) => call.url.pathname)).toEqual(["/api/v1/admin/groups/all", "/api/v1/admin/groups"]);
});

it.each([null, { items: null, total: 0 }, []])("recognizes /all empty list %j", async (data) => {
  const { client, request } = setup(() => ok(data));
  expect(await client.listGroups()).toEqual([]);
  expect(request).toHaveBeenCalledOnce();
});

it.each([
  { items: null, total: 0, page: 1, pages: 0 }, { items: [], total: 0, page: 1, pages: 1 },
  { items: null, total: 0 },
])("recognizes paginated empty Go slice %j", async (data) => {
  const { client } = setup(() => ok(data));
  expect(await client.listOpenAIAccounts()).toEqual([]);
  expect(await client.findOpenAIAccountByEmail(email)).toBeNull();
});

it("scans the full catalog and detects case-insensitive ambiguity across pages", async () => {
  let duplicate = false;
  const { client, request } = setup(({ url }) => {
    const page = Number(url.searchParams.get("page"));
    return ok({ items: [page === 1 ? account(11, duplicate ? email : "someone@ex.co") : account(73)],
      page, page_size: 1, page_count: 2, pages: 2, total: 2 });
  });
  expect(await client.findOpenAIAccountByEmail(email.toUpperCase())).toMatchObject({ id: 73 });
  expect(request.mock.calls.map(([{ url }]) => url.searchParams.get("page"))).toEqual(["1", "2"]);
  duplicate = true;
  await expect(client.findOpenAIAccountByEmail(email)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/#11.*#73/) });
});

it("preserves Wei-Shaw AccountListItem status fields across OpenAI OAuth account pages", async () => {
  const accounts: RemoteOpenAIAccount[] = [{
    ...account(11), status: "error", error_message: "expired token", schedulable: false,
    expires_at: 1_797_000_000, auto_pause_on_expired: true, last_used_at: "2026-12-08T15:00:00Z",
    created_at: "2026-12-01T08:00:00Z", updated_at: "2026-12-08T15:40:00Z",
    rate_limited_at: "2026-12-08T15:30:00Z", rate_limit_reset_at: "2026-12-08T16:30:00Z",
    overload_until: "2026-12-08T15:55:00Z", temp_unschedulable_until: "2026-12-08T16:00:00Z",
    temp_unschedulable_reason: "upstream overload", proxy_id: 31, group_ids: [2, 5], concurrency: 0, priority: 0,
    credentials_status: { access_token: true, refresh_token: false },
    extra: { email, usage: { remaining: 0 } },
    credentials: { email, access_token: "remote-token", expires_at: "2026-12-08T16:00:00Z" },
  }, {
    ...account(73), status: "active", error_message: "", schedulable: true, expires_at: null,
    auto_pause_on_expired: false, last_used_at: null, created_at: null, updated_at: null,
    rate_limited_at: null, rate_limit_reset_at: null, overload_until: null, temp_unschedulable_until: null,
    temp_unschedulable_reason: "", proxy_id: null, group_ids: [], concurrency: 3, priority: 50,
    credentials_status: null, extra: null, credentials: null,
  }];
  const { client, request } = setup(({ url }) => {
    const page = Number(url.searchParams.get("page"));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      platform: "openai", type: "oauth", lite: "true", page_size: "200", page: String(page),
    });
    return ok({ items: [accounts[page - 1]], page, page_size: 1, pages: 2, total: 2 });
  });

  expect(await client.listOpenAIAccounts("", 200)).toEqual(accounts);
  expect(request.mock.calls.map(([{ url }]) => url.searchParams.get("page"))).toEqual(["1", "2"]);
});

it.each([
  { items: [{ id: 12 }] }, { items: [] }, { items: null }, { page: 1 }, { page: "2" },
  { page_size: 2 }, { page_size: true }, { pages: 1 }, { pages: "2" }, { total: 3 }, { total: true },
  { items: [{ id: 0 }] }, { items: [{ id: true }] }, { items: [{ id: "73" }] }, { items: [{ id: 73 }, { id: 74 }] },
])("refuses incomplete pagination metadata %j", async (adjustment) => {
  const { client } = setup(({ url }) => Number(url.searchParams.get("page")) === 1 ?
    ok({ items: [{ id: 12 }], page: 1, page_size: 1, pages: 2, total: 2 }) :
    ok({ items: [{ id: 73 }], page: 2, page_size: 1, pages: 2, total: 2, ...adjustment }));
  await expect(client.findOpenAIAccountByEmail(email)).rejects.toThrow(/扫描未完成.*第 2 页/);
});

it("reports a failed page and does not retry HTTP errors", async () => {
  const { client, request } = setup(({ url }) => url.searchParams.get("page") === "1" ?
    ok({ items: [{ id: 12 }], page: 1, pages: 2 }) : { statusCode: 502, body: '{"detail":"upstream"}' });
  await expect(client.listOpenAIAccounts()).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/第 2 页.*upstream/) });
  expect(request).toHaveBeenCalledTimes(2);
});

it("retries transient read failures with linear backoff", async () => {
  let calls = 0;
  const { client, request, sleep } = setup(() => {
    if (++calls < 3) throw fault(calls === 1 ? "ECONNREFUSED" : "UND_ERR_BODY_TIMEOUT");
    return ok([]);
  });
  expect(await client.listGroups()).toEqual([]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(sleep.mock.calls).toEqual([[600, undefined], [1200, undefined]]);
});

it("honors an abort during a read without retrying", async () => {
  const controller = new AbortController();
  const started = deferred<void>();
  const { client, request } = setup(({ signal }) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    started.resolve();
  }));
  const pending = client.listGroups(controller.signal);
  await started.promise;
  controller.abort(new Error("cancelled"));
  await expect(pending).rejects.toThrow("cancelled");
  expect(request).toHaveBeenCalledOnce();
});

describe("deletes never follow a redirect or retry", () => {
  it.each([
    [200, true], [204, true], [404, false], [307, Sub2APIError], [403, Sub2APIError],
    [500, UncertainRemoteResult], [408, UncertainRemoteResult],
  ])("classifies HTTP %s", async (statusCode, expected) => {
    const { client, request } = setup(() => ({ statusCode, body: "" }));
    const deleted = client.deleteOpenAIAccount(73);
    if (typeof expected === "boolean") await expect(deleted).resolves.toBe(expected);
    else await expect(deleted).rejects.toMatchObject({ constructor: expected, statusCode });
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      method: "DELETE", maxRedirections: 0, headers: { "x-api-key": "test-admin" },
    }));
    if (statusCode === 307) await expect(deleted).rejects.toThrow("Sub2API 删除请求返回了重定向（HTTP 307）。");
  });

  it.each([
    ["ECONNREFUSED", undefined, Sub2APIError], ["ENOTFOUND", undefined, Sub2APIError],
    ["EAI_AGAIN", undefined, Sub2APIError], ["EHOSTUNREACH", undefined, Sub2APIError],
    ["ENETUNREACH", undefined, Sub2APIError], ["ECONNABORTED", "connect", Sub2APIError],
    ["UND_ERR_CONNECT_TIMEOUT", undefined, Sub2APIError], ["UND_ERR_PROXY", undefined, Sub2APIError],
    ["UND_ERR_INVALID_ARG", undefined, Sub2APIError], ["ERR_INVALID_PROTOCOL", undefined, Sub2APIError],
    ["UND_ERR_HEADERS_TIMEOUT", undefined, UncertainRemoteResult], ["UND_ERR_BODY_TIMEOUT", undefined, UncertainRemoteResult],
    ["UND_ERR_SOCKET", undefined, UncertainRemoteResult], ["ECONNRESET", undefined, UncertainRemoteResult],
    ["EPIPE", undefined, UncertainRemoteResult], ["HPE_INVALID_CONSTANT", undefined, UncertainRemoteResult],
  ])("classifies transport error %s during %s", async (code, phase, expected) => {
    const { client, request, sleep } = setup(() => { throw fault(code, phase); });
    await expect(client.deleteOpenAIAccount(73)).rejects.toMatchObject({ constructor: expected });
    expect(request).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });
});

it.each(["create", "apply", "exchange", "schedule", "create-from-oauth"])("never retries a connect failure during %s", async (operation) => {
  const { client, request, sleep } = setup(() => { throw fault("UND_ERR_CONNECT_TIMEOUT"); });
  const exchange = { sessionId: "sid", code: "c", state: "s" };
  const writes = {
    create: () => client.createOpenAIAccount(tokens, create),
    apply: () => client.applyOAuthCredentials(7, tokens),
    exchange: () => client.exchangeOpenAICode(exchange),
    schedule: () => client.enableAccountScheduling(7),
    "create-from-oauth": () => client.createAccountFromOAuth(exchange),
  } as const;
  await expect(writes[operation as keyof typeof writes]()).rejects.toMatchObject({ constructor: Sub2APIError });
  expect(request).toHaveBeenCalledOnce();
  expect(sleep).not.toHaveBeenCalled();
});

it("distinguishes invalid receipts after possible writes and scheduling failures", async () => {
  const { client } = setup(({ url }) => {
    if (url.pathname.endsWith("/schedulable")) return { statusCode: 500, body: '{"message":"scheduling problem"}' };
    return ok({ id: 9 });
  });
  await expect(client.exchangeOpenAICode({ sessionId: "s", code: "c", state: "s" })).rejects.toBeInstanceOf(UncertainRemoteResult);
  await expect(client.applyOAuthCredentials(7, tokens, { operationId: "op" })).rejects.toBeInstanceOf(UncertainRemoteResult);
  expect(await client.applyOAuthCredentials(9, tokens, { operationId: "op" })).toMatchObject({ _schedulable_warning: "scheduling problem" });
});
