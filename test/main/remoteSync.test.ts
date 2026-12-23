import { describe, expect, it } from "vitest";
import type { AccountIdentity, RemoteOpenAIAccount } from "@shared/types";
import { classifyRemoteAccount, RemoteCatalog } from "../../src/main/remoteSync";
import { emailKey, extractRemoteAccountEmails, getRemoteAccountDisplayEmail } from "../../src/shared/accountIdentity";

const now = Date.parse("2026-12-10T12:00:00Z");
const future = new Date(now + 600_000).toISOString();
const past = new Date(now - 600_000).toISOString();

it("normalizes and deduplicates all identity sources without lowercasing the displayed address", () => {
  const account = {
    id: 1, email: " USER@Example.com ", extra: { email: " user@Example.com " },
    credentials: { email: " AltStraße@Example.com " },
  };
  expect(emailKey("Λόγος@Example.gr")).toBe("λόγοσ@example.gr");
  expect(extractRemoteAccountEmails(account)).toEqual(new Set(["user@example.com", "altstrasse@example.com"]));
  expect(extractRemoteAccountEmails({ id: 2, email: " ", credentials: { email: 123 } })).toEqual(new Set());
  expect(getRemoteAccountDisplayEmail(account)).toBe("user@Example.com");
  expect(getRemoteAccountDisplayEmail({ ...account, extra: { email: " " } })).toBe("AltStraße@Example.com");
  expect(getRemoteAccountDisplayEmail({ ...account, extra: null, credentials: null })).toBe("USER@Example.com");
  expect(getRemoteAccountDisplayEmail({ id: 4 })).toBe("");
});

describe("remote health", () => {
  function health(fields: Partial<RemoteOpenAIAccount>) {
    return classifyRemoteAccount({ id: 1, ...fields }, now);
  }

  it("prioritizes errors and expiry over disabled scheduling and rate limits", () => {
    expect(health({ status: "ERROR", error_message: "revoked", schedulable: false, rate_limit_reset_at: future }))
      .toMatchObject({ category: "error", label: "中转异常", detail: "revoked" });
    expect(health({ status: "error" }).detail).toContain("重新登录");
    expect(health({ error_message: "upstream 401" })).toMatchObject({ category: "error", detail: "upstream 401" });
    expect(health({ status: "expired", schedulable: false })).toMatchObject({ category: "error", label: "已过期" });
    const expiry = { status: "active", auto_pause_on_expired: true, expires_at: now / 1000 };
    expect(health(expiry)).toMatchObject({ category: "error", detail: expect.stringMatching(/已于 .*\d:\d\d 过期/) });
    expect(health({ ...expiry, expires_at: now / 1000 + 1 }).category).toBe("healthy");
    expect(health({ ...expiry, auto_pause_on_expired: false }).category).toBe("healthy");
  });

  it("distinguishes disabled accounts, paused scheduling and unknown statuses", () => {
    expect(health({ status: "disabled", schedulable: false })).toMatchObject({ category: "paused", label: "已停用" });
    expect(health({ status: "inactive", error_message: "管理员手动停用" }))
      .toMatchObject({ category: "paused", detail: "管理员手动停用" });
    expect(health({ status: "active", schedulable: false, temp_unschedulable_until: future }))
      .toMatchObject({ category: "paused", label: "已暂停调度" });
    expect(health({ status: "maintenance" })).toMatchObject({ category: "paused", label: "maintenance" });
  });

  it("reports only the highest priority limit still in effect", () => {
    const limits = { temp_unschedulable_until: future, overload_until: future, rate_limit_reset_at: future };
    expect(health({ ...limits, temp_unschedulable_reason: "连续 5xx 熔断" })).toMatchObject({
      category: "limited", label: "临时停用", detail: expect.stringMatching(/连续 5xx 熔断.*恢复于/),
    });
    limits.temp_unschedulable_until = past;
    expect(health(limits)).toMatchObject({ category: "limited", label: "过载冷却" });
    limits.overload_until = past;
    expect(health(limits)).toMatchObject({ category: "limited", label: "限流中" });
    limits.rate_limit_reset_at = past;
    expect(health(limits).category).toBe("healthy");
  });

  it("treats expired refreshable tokens as a hint, not account expiry", () => {
    expect(health({})).toMatchObject({ category: "healthy", tokenExpiredHint: false, detail: "" });
    expect(health({ status: "active", credentials: { plan_type: "team", expires_at: past }, last_used_at: past }))
      .toMatchObject({
        category: "healthy", tokenExpiredHint: true, planType: "team", lastUsedAt: expect.stringMatching(/\d:\d\d/),
        detail: expect.stringContaining("自动刷新"),
      });
    expect(health({ credentials: { expires_at: now / 1000 + 3600 } }))
      .toMatchObject({ tokenExpiredHint: false, detail: expect.stringMatching(/Token 有效至 .*\d:\d\d/) });
  });

  it("resets absolute and relative usage windows without turning missing observations into zero", () => {
    const account = { id: 77, extra: {
      codex_usage_updated_at: new Date(now - 60_000).toISOString(),
      codex_5h_used_percent: "87.5", codex_5h_reset_after_seconds: 120,
      codex_7d_used_percent: 91, codex_7d_reset_at: now / 1000,
    } };
    const windows = health(account).usageWindows;
    expect(windows).toMatchObject([
      { label: "5h", percent: 87.5, resetAt: expect.stringMatching(/\d:\d\d/) }, { label: "7d", percent: 0 },
    ]);
    expect(classifyRemoteAccount(account, now + 60_000).usageWindows[0])
      .toMatchObject({ percent: 0, resetAt: windows[0].resetAt });
    expect(health({ extra: { codex_5h_used_percent: null, codex_7d_used_percent: " " } }).usageWindows).toEqual([]);
  });
});

function local(id: string, fields: Partial<AccountIdentity> = {}): AccountIdentity {
  return { id, email: `${id}@example.com`, target_account_id: null, last_sub2api_account_id: null, ...fields };
}

it("projects deduplicated group IDs and safe labels for all accounts, including conflicts and ungrouped rows", () => {
  const catalog = new RemoteCatalog([
    { id: 1, group_ids: [7, 17, 7], credentials: { plan_type: "plus", access_token: "private" } },
    { id: 2, email: "same@example.com", groups: [{ id: 9, name: "内联组", notes: "private" }], schedulable: false },
    { id: 3, email: "same@example.com", extra: { plan_type: "pro", token: "private" }, rate_limit_reset_at: future },
  ], now, [{ id: 7, name: "一组 · #17", notes: "private" }]);
  const report = catalog.report([local("same")]);
  expect(report.matches[0].category).toBe("conflict");
  expect(catalog.accounts).toMatchObject([
    { id: 1, groupMemberships: [{ id: 7, label: "一组 · #17 #7" }, { id: 17, label: "#17" }], planType: "plus", healthCategory: "healthy" },
    { id: 2, groupMemberships: [{ id: 9, label: "内联组 #9" }], healthCategory: "paused" },
    { id: 3, groupMemberships: [], planType: "pro", healthCategory: "limited" },
  ]);
  expect(JSON.stringify(catalog.accounts)).not.toContain("private");
});

describe("check account identity", () => {
  const credentials = {
    email: "Owner@example.com", chatgpt_account_id: "workspace-private", chatgpt_user_id: "user-private",
    organization_id: "organization-private", access_token: "access-private",
    model_mapping: { "relay-private": "gpt-5.4", invalid: { secret: "secret-private" } },
  };
  const raw = { id: 42, name: "Selected", credentials, extra: { email: "owner@example.com", secret: "extra-private" } };
  const connection = "https://relay.example|api_key|admin-private";

  it("binds stable normalized identity, not mutable health, token or scheduling data", () => {
    const identity = (row: RemoteOpenAIAccount, key = connection) =>
      new RemoteCatalog([row], now, [], key).accounts[0].checkIdentity;
    const initial = identity(raw);
    expect(initial).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    expect(identity({
      ...raw, updated_at: future, status: "disabled", schedulable: false, group_ids: [9],
      credentials: { ...credentials, email: " OWNER@example.com ", access_token: "refreshed", expires_at: future },
      extra: { codex_5h_used_percent: 95 },
    })).toBe(initial);
    expect(identity(raw, "https://other.example|api_key|admin-private")).not.toBe(initial);
    expect(identity(raw, "https://relay.example|bearer|admin-private")).not.toBe(initial);
    expect(identity(raw, "https://relay.example|api_key|another-admin")).not.toBe(initial);
    expect(identity({ ...raw, id: 43 })).not.toBe(initial);
    expect(identity({ ...raw, name: "Replacement" })).not.toBe(initial);
    expect(identity({ ...raw, created_at: future })).not.toBe(initial);
    for (const key of ["email", "chatgpt_account_id", "chatgpt_user_id", "organization_id"]) {
      expect(identity({ ...raw, extra: null, credentials: { ...credentials, [key]: "replacement" } })).not.toBe(initial);
    }
  });

  it("keeps check metadata off every renderer projection and never caches raw credentials or extra", () => {
    const catalog = new RemoteCatalog([raw, { ...raw, id: 43 }], now, [], connection);
    const selected = catalog.getAccount(42)!;
    expect(catalog.getAccount(999)).toBeUndefined();
    expect(selected.workspace).toEqual({
      chatgpt_account_id: "workspace-private", chatgpt_user_id: "user-private", organization_id: "organization-private",
    });
    expect(selected.modelMapping).toEqual(new Map([["relay-private", "gpt-5.4"]]));
    expect(selected).not.toHaveProperty("credentials");
    expect(selected).not.toHaveProperty("extra");
    expect(JSON.stringify(selected)).not.toMatch(/access-private|extra-private|secret-private|admin-private/);
    const conflict = catalog.report([local("owner")]);
    const target = catalog.report([local("owner", { target_account_id: 42 })]);
    for (const view of [
      ...catalog.accounts, ...conflict.matches[0].conflictAccounts, target.matches[0].remoteAccount!, target.remoteOnly[0].account,
    ]) {
      expect(view.checkIdentity).toBe(catalog.getAccount(view.id)?.checkIdentity);
      expect(view).not.toHaveProperty("modelMapping");
      expect(view).not.toHaveProperty("workspace");
      expect(JSON.stringify(view)).not.toContain("private");
    }
  });

  it("retains disabled rows and marks only ambiguous owners and Spark shadows unavailable", () => {
    const catalog = new RemoteCatalog([
      { id: 1, status: "disabled", schedulable: false, parent_account_id: null, quota_dimension: "global" },
      { id: 2, parent_account_id: 1, quota_dimension: "spark" },
      { id: 3, parent_account_id: 1 },
      { id: 4, quota_dimension: "spark" },
      { id: 5, extra: { email: "a@example.com" }, credentials: { email: "b@example.com" } },
      { id: 6, extra: { chatgpt_account_id: "different" }, credentials },
    ], now);
    expect(catalog.accounts.map((item) => item.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(catalog.accounts[0].healthCategory).toBe("paused");
    expect(catalog.getAccount(1)?.checkUnavailableReason).toBeUndefined();
    for (const item of catalog.accounts) expect(item.checkIdentity).toBeTruthy();
    for (const id of [2, 3, 4]) expect(catalog.getAccount(id)?.checkUnavailableReason).toMatch(/Spark.*主账号/);
    expect(catalog.accounts[4].checkUnavailableReason).toMatch(/邮箱.*冲突/);
    expect(catalog.accounts[5].checkUnavailableReason).toMatch(/工作区.*冲突/);
  });
});

it("respects explicit targets and excludes ambiguous or mismatched accounts from suggested logins", () => {
  const catalog = new RemoteCatalog([
    { id: 1, extra: { email: "TARGET@example.com" } },
    { id: 2, extra: { email: "owner@example.com" }, credentials: { email: "other@example.com" } },
    { id: 3, name: "A", email: "duplicate@example.com" },
    { id: 4, name: "B", email: "duplicate@example.com" },
  ], now);
  const { matches, remoteOnly, summary } = catalog.report([
    local("target", { target_account_id: 1 }),
    local("missing", { target_account_id: 999, email: "target@example.com" }),
    local("owner", { target_account_id: 2 }), local("wrong", { target_account_id: 1 }), local("duplicate"),
  ]);
  expect(matches).toMatchObject([
    { matchKind: "target_id", remoteAccountId: 1, category: "healthy", needsLogin: false },
    { matchKind: "target_missing", category: "missing", detail: expect.stringContaining("#999"), needsLogin: true },
    { matchKind: "email_mismatch", category: "conflict", needsLogin: false, detail: expect.stringMatching(/other@.*owner@/) },
    { matchKind: "email_mismatch", remoteAccountId: 1, needsLogin: false },
    { matchKind: "ambiguous", category: "conflict", needsLogin: false, conflictAccounts: [{ id: 3 }, { id: 4 }],
      detail: expect.stringMatching(/#3 A.*#4 B/) },
  ]);
  expect(remoteOnly).toEqual([]);
  expect(summary).toMatchObject({ healthyCount: 1, conflictCount: 3, needsLoginCount: 1 });
});

it("uses the last ID only for anonymous accounts, counts duplicate locals and sorts remote-only rows by severity then ID", () => {
  const catalog = new RemoteCatalog([
    { id: 1, credentials: { email: "err@example.com" }, status: "error" },
    { id: 2, schedulable: false }, { id: 3, email: "another@example.com" },
    { id: 4, email: "shared@example.com", rate_limit_reset_at: future },
    { id: 9, status: "error" }, { id: 8, status: "disabled" }, { id: 7, status: "expired" },
    { id: 6, overload_until: future }, { id: 5, status: "active" },
  ], now);
  const { matches, remoteOnly, summary } = catalog.report([
    local("ERR", { last_sub2api_account_id: 2 }), local("anonymous", { last_sub2api_account_id: 2 }),
    local("different", { last_sub2api_account_id: 3 }), local("new"),
    local("shared"), local("copy", { email: "Shared@example.com" }),
  ]);
  expect(matches).toMatchObject([
    { matchKind: "email", remoteAccountId: 1, category: "error", needsLogin: true },
    { matchKind: "last_id", remoteAccountId: 2, category: "paused", needsLogin: false },
    { matchKind: "not_found", needsLogin: true }, { matchKind: "not_found", needsLogin: true },
    { remoteAccountId: 4, category: "limited" }, { remoteAccountId: 4, category: "limited" },
  ]);
  expect(remoteOnly.map(({ account }) => account.id)).toEqual([7, 9, 8, 6, 3, 5]);
  expect(summary).toEqual({
    remoteTotal: 9, localTotal: 6, healthyCount: 0, errorCount: 1, pausedCount: 1, limitedCount: 2,
    missingCount: 2, conflictCount: 0, needsLoginCount: 3, remoteOnlyCount: 6,
  });
});
