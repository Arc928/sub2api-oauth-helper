import { describe, expect, it } from "vitest";
import type { RemoteOpenAIAccount } from "@shared/types";
import {
  classifyRemoteAccount,
  computeRemoteAccountSync,
  emailKey,
  extractRemoteAccountEmails,
  getRemoteAccountDisplayEmail,
} from "@renderer/lib/remoteSync";
import { makeAccount } from "./helpers/mockApi";

const NOW_MS = Date.parse("2026-12-10T12:00:00Z");

describe("remoteSync pure module", () => {
  describe("email helpers", () => {
    it("normalizes case, German ß -> ss, and Greek final ς -> σ verbatim", () => {
      expect(emailKey("Alice@Example.COM")).toBe("alice@example.com");
      expect(emailKey("Straße@Example.de")).toBe("strasse@example.de");
      expect(emailKey("Λόγος@Example.gr")).toBe("λόγοσ@example.gr");
    });

    it("extracts normalized emails from account, extra, and credentials and deduplicates", () => {
      const account: RemoteOpenAIAccount = {
        id: 1,
        email: "  USER@Example.com ",
        extra: { email: "user@example.com" },
        credentials: { email: "AltStraße@Example.com" },
      };
      const emails = extractRemoteAccountEmails(account);
      expect([...emails].sort()).toEqual(["altstrasse@example.com", "user@example.com"]);

      expect(
        extractRemoteAccountEmails({
          id: 2,
          email: "   ",
          extra: null,
          credentials: { email: 123 },
        }),
      ).toEqual(new Set());
    });

    it("picks display email with precedence extra -> credentials -> account preserving original casing", () => {
      expect(
        getRemoteAccountDisplayEmail({
          id: 1,
          email: "Top@Example.com",
          extra: { email: " Extra@Example.com " },
          credentials: { email: "Cred@Example.com" },
        }),
      ).toBe("Extra@Example.com");

      expect(
        getRemoteAccountDisplayEmail({
          id: 2,
          email: "Top@Example.com",
          extra: { email: "   " },
          credentials: { email: " Cred@Example.com " },
        }),
      ).toBe("Cred@Example.com");

      expect(
        getRemoteAccountDisplayEmail({
          id: 3,
          email: " Top@Example.com ",
          extra: null,
          credentials: null,
        }),
      ).toBe("Top@Example.com");

      expect(getRemoteAccountDisplayEmail({ id: 4 })).toBe("");
    });
  });

  describe("classifyRemoteAccount precedence", () => {
    it("prioritizes status=error and omitted status with error_message above all other states", () => {
      const explicitError = classifyRemoteAccount(
        {
          id: 10,
          status: "ERROR",
          error_message: "invalid_grant: token revoked",
          schedulable: false,
          rate_limit_reset_at: new Date(NOW_MS + 600_000).toISOString(),
          credentials: { plan_type: "plus" },
        },
        NOW_MS,
      );
      expect(explicitError.category).toBe("error");
      expect(explicitError.label).toBe("中转异常");
      expect(explicitError.tone).toBe("danger");
      expect(explicitError.detail).toBe("invalid_grant: token revoked");
      expect(explicitError.planType).toBe("plus");

      const defaultErrorMsg = classifyRemoteAccount({ id: 11, status: "error" }, NOW_MS);
      expect(defaultErrorMsg.category).toBe("error");
      expect(defaultErrorMsg.detail).toBe("中转站标记为异常状态，建议重新登录");

      const omittedStatusWithErr = classifyRemoteAccount(
        { id: 12, error_message: "upstream 401" },
        NOW_MS,
      );
      expect(omittedStatusWithErr.category).toBe("error");
      expect(omittedStatusWithErr.label).toBe("中转异常");
      expect(omittedStatusWithErr.detail).toBe("upstream 401");
    });

    it("handles status=expired and auto_pause_on_expired past vs future", () => {
      const expiredByStatus = classifyRemoteAccount(
        {
          id: 20,
          status: "expired",
          schedulable: false,
        },
        NOW_MS,
      );
      expect(expiredByStatus.category).toBe("error");
      expect(expiredByStatus.label).toBe("已过期");
      expect(expiredByStatus.tone).toBe("danger");
      expect(expiredByStatus.detail).toBe("账号已过期");

      const expiredByTimestamp = classifyRemoteAccount(
        {
          id: 21,
          status: "active",
          auto_pause_on_expired: true,
          expires_at: Math.floor((NOW_MS - 60_000) / 1000),
        },
        NOW_MS,
      );
      expect(expiredByTimestamp.category).toBe("error");
      expect(expiredByTimestamp.label).toBe("已过期");
      expect(expiredByTimestamp.detail).toContain("账号已于 ");
      expect(expiredByTimestamp.detail).toContain(" 过期");

      const futureExpiry = classifyRemoteAccount(
        {
          id: 22,
          status: "active",
          auto_pause_on_expired: true,
          expires_at: Math.floor((NOW_MS + 3_600_000) / 1000),
        },
        NOW_MS,
      );
      expect(futureExpiry.category).toBe("healthy");
      expect(futureExpiry.label).toBe("已登录");

      const autoPauseDisabled = classifyRemoteAccount(
        {
          id: 23,
          status: "active",
          auto_pause_on_expired: false,
          expires_at: Math.floor((NOW_MS - 60_000) / 1000),
        },
        NOW_MS,
      );
      expect(autoPauseDisabled.category).toBe("healthy");
    });

    it("classifies disabled, inactive, schedulable=false, and unknown non-active status as paused", () => {
      const disabled = classifyRemoteAccount(
        { id: 30, status: "disabled", schedulable: false },
        NOW_MS,
      );
      expect(disabled.category).toBe("paused");
      expect(disabled.label).toBe("已停用");
      expect(disabled.tone).toBe("warning");
      expect(disabled.detail).toBe("中转站账号已停用");

      const inactive = classifyRemoteAccount(
        { id: 31, status: "inactive", error_message: "管理员手动停用" },
        NOW_MS,
      );
      expect(inactive.category).toBe("paused");
      expect(inactive.label).toBe("已停用");
      expect(inactive.detail).toBe("管理员手动停用");

      const pausedSched = classifyRemoteAccount(
        {
          id: 32,
          status: "active",
          schedulable: false,
          temp_unschedulable_until: new Date(NOW_MS + 600_000).toISOString(),
        },
        NOW_MS,
      );
      expect(pausedSched.category).toBe("paused");
      expect(pausedSched.label).toBe("已暂停调度");
      expect(pausedSched.detail).toBe("调度已关闭");

      const unknownStatus = classifyRemoteAccount(
        { id: 33, status: "maintenance", schedulable: true },
        NOW_MS,
      );
      expect(unknownStatus.category).toBe("paused");
      expect(unknownStatus.label).toBe("maintenance");
      expect(unknownStatus.tone).toBe("warning");
    });

    it("applies limited precedence temp_unschedulable_until > overload_until > rate_limit_reset_at and ignores past timestamps", () => {
      const futureIso = new Date(NOW_MS + 1_800_000).toISOString();
      const pastIso = new Date(NOW_MS - 1_800_000).toISOString();

      const tempUnsched = classifyRemoteAccount(
        {
          id: 40,
          status: "active",
          schedulable: true,
          temp_unschedulable_until: futureIso,
          temp_unschedulable_reason: "连续 5xx 熔断",
          overload_until: futureIso,
          rate_limit_reset_at: futureIso,
        },
        NOW_MS,
      );
      expect(tempUnsched.category).toBe("limited");
      expect(tempUnsched.label).toBe("临时停用");
      expect(tempUnsched.tone).toBe("warning");
      expect(tempUnsched.detail).toContain("连续 5xx 熔断");
      expect(tempUnsched.detail).toContain("恢复于 ");

      const overloaded = classifyRemoteAccount(
        {
          id: 41,
          status: "active",
          temp_unschedulable_until: pastIso,
          overload_until: futureIso,
          rate_limit_reset_at: futureIso,
        },
        NOW_MS,
      );
      expect(overloaded.category).toBe("limited");
      expect(overloaded.label).toBe("过载冷却");
      expect(overloaded.detail).toContain("过载冷却至 ");

      const rateLimited = classifyRemoteAccount(
        {
          id: 42,
          status: "active",
          overload_until: pastIso,
          rate_limit_reset_at: futureIso,
        },
        NOW_MS,
      );
      expect(rateLimited.category).toBe("limited");
      expect(rateLimited.label).toBe("限流中");
      expect(rateLimited.detail).toContain("限流恢复 ");

      const recovered = classifyRemoteAccount(
        {
          id: 43,
          status: "active",
          temp_unschedulable_until: pastIso,
          overload_until: pastIso,
          rate_limit_reset_at: pastIso,
        },
        NOW_MS,
      );
      expect(recovered.category).toBe("healthy");
      expect(recovered.label).toBe("已登录");
    });

    it("keeps active account with expired credentials.expires_at healthy with tokenExpiredHint=true, and handles minimal account", () => {
      const minimal = classifyRemoteAccount({ id: 50 }, NOW_MS);
      expect(minimal.category).toBe("healthy");
      expect(minimal.label).toBe("已登录");
      expect(minimal.tone).toBe("success");
      expect(minimal.tokenExpiredHint).toBe(false);
      expect(minimal.detail).toBe("");

      const activeExpiredTokenIso = classifyRemoteAccount(
        {
          id: 51,
          status: "active",
          schedulable: true,
          credentials: {
            plan_type: "team",
            expires_at: new Date(NOW_MS - 300_000).toISOString(),
          },
          last_used_at: new Date(NOW_MS - 60_000).toISOString(),
        },
        NOW_MS,
      );
      expect(activeExpiredTokenIso.category).toBe("healthy");
      expect(activeExpiredTokenIso.label).toBe("已登录");
      expect(activeExpiredTokenIso.tone).toBe("success");
      expect(activeExpiredTokenIso.tokenExpiredHint).toBe(true);
      expect(activeExpiredTokenIso.detail).toBe("Token 已过期（待中转自动刷新）");
      expect(activeExpiredTokenIso.planType).toBe("team");
      expect(activeExpiredTokenIso.lastUsedAt).not.toBe("");

      const activeValidUnixToken = classifyRemoteAccount(
        {
          id: 52,
          status: "active",
          credentials: {
            expires_at: Math.floor((NOW_MS + 3_600_000) / 1000),
          },
        },
        NOW_MS,
      );
      expect(activeValidUnixToken.category).toBe("healthy");
      expect(activeValidUnixToken.tokenExpiredHint).toBe(false);
      expect(activeValidUnixToken.detail).toContain("Token 有效至 ");
    });
  });

  it("resolves absolute and relative reset times without counting missing observations as zero usage", () => {
    const observed = NOW_MS - 60_000;
    const account = {
      id: 77,
      extra: {
        codex_usage_updated_at: new Date(observed).toISOString(),
        codex_5h_used_percent: "87.5",
        codex_5h_reset_after_seconds: 120,
        codex_7d_used_percent: 91,
        codex_7d_reset_at: NOW_MS / 1000,
      },
    };
    const health = classifyRemoteAccount(account, NOW_MS);
    expect(health.usageWindows).toMatchObject([
      { label: "5h", percent: 87.5 },
      { label: "7d", percent: 0 },
    ]);
    const next = classifyRemoteAccount(account, observed + 120_000);
    expect(next.usageWindows[0].percent).toBe(0);
    expect(next.usageWindows[0].resetAt).toBe(health.usageWindows[0].resetAt);
    expect(classifyRemoteAccount({
      id: 78, extra: { codex_5h_used_percent: null, codex_7d_used_percent: " " },
    }).usageWindows).toEqual([]);
  });

  describe("computeRemoteAccountSync matching & summary", () => {
    it("resolves target_id, target_missing, email_mismatch, email, ambiguous, last_id fallback, not_found, duplicate local emails, and remoteOnly severity sort", () => {
      const localAccounts = [
        makeAccount({ id: "l-target-ok", email: "target-ok@example.com", target_account_id: 101 }),
        makeAccount({ id: "l-target-miss", email: "target-miss@example.com", target_account_id: 999 }),
        makeAccount({ id: "l-target-mismatch", email: "expected@example.com", target_account_id: 102 }),
        makeAccount({ id: "l-email-err", email: "ErrUser@example.com" }),
        makeAccount({ id: "l-ambiguous", email: "dup-remote@example.com" }),
        makeAccount({
          id: "l-last-id-ok",
          email: "no-remote-email@example.com",
          last_sub2api_account_id: 106,
        }),
        makeAccount({
          id: "l-last-id-skip",
          email: "other-local@example.com",
          last_sub2api_account_id: 107,
        }),
        makeAccount({ id: "l-not-found", email: "brand-new@example.com" }),
        makeAccount({ id: "l-dup-local-1", email: "Shared@example.com" }),
        makeAccount({ id: "l-dup-local-2", email: "shared@example.com" }),
      ];

      const futureIso = new Date(NOW_MS + 1_200_000).toISOString();
      const remoteAccounts: RemoteOpenAIAccount[] = [
        {
          id: 101,
          name: "Target OK",
          extra: { email: "TARGET-OK@example.com" },
          status: "active",
          schedulable: true,
        },
        {
          id: 102,
          name: "Mismatch Target",
          extra: { email: "someone-else@example.com" },
          status: "active",
        },
        {
          id: 103,
          name: "Errored Account",
          credentials: { email: "erruser@example.com", plan_type: "plus" },
          status: "error",
          error_message: "token invalid",
        },
        { id: 104, name: "Dup A", email: "dup-remote@example.com", status: "active" },
        { id: 105, name: "Dup B", email: "dup-remote@example.com", status: "active" },
        { id: 106, name: "No Email Remote", status: "active", schedulable: false },
        {
          id: 107,
          name: "Has Different Email",
          email: "different-owner@example.com",
          status: "active",
        },
        {
          id: 108,
          name: "Shared Remote",
          email: "shared@example.com",
          status: "active",
          rate_limit_reset_at: futureIso,
        },
        // Remote-only accounts to verify severity sorting: error -> paused -> limited -> healthy, then id asc
        { id: 205, name: "RO Healthy B", email: "ro-hb@example.com", status: "active" },
        { id: 201, name: "RO Healthy A", email: "ro-ha@example.com", status: "active" },
        {
          id: 204,
          name: "RO Limited",
          email: "ro-lim@example.com",
          status: "active",
          overload_until: futureIso,
        },
        { id: 203, name: "RO Paused", email: "ro-pause@example.com", status: "disabled" },
        {
          id: 202,
          name: "RO Error B",
          email: "ro-eb@example.com",
          status: "error",
          error_message: "401",
        },
        {
          id: 200,
          name: "RO Error A",
          email: "ro-ea@example.com",
          status: "expired",
        },
      ];

      const result = computeRemoteAccountSync(localAccounts, remoteAccounts, NOW_MS);

      // 1. target_id match
      const mTargetOk = result.byEntryId.get("l-target-ok")!;
      expect(mTargetOk.matchKind).toBe("target_id");
      expect(mTargetOk.category).toBe("healthy");
      expect(mTargetOk.remoteAccountId).toBe(101);
      expect(mTargetOk.needsLogin).toBe(false);

      // 2. target_missing
      const mTargetMiss = result.byEntryId.get("l-target-miss")!;
      expect(mTargetMiss.matchKind).toBe("target_missing");
      expect(mTargetMiss.category).toBe("missing");
      expect(mTargetMiss.label).toBe("目标缺失");
      expect(mTargetMiss.tone).toBe("danger");
      expect(mTargetMiss.detail).toContain("#999");
      expect(mTargetMiss.needsLogin).toBe(true);

      // 3. email_mismatch
      const mMismatch = result.byEntryId.get("l-target-mismatch")!;
      expect(mMismatch.matchKind).toBe("email_mismatch");
      expect(mMismatch.category).toBe("conflict");
      expect(mMismatch.label).toBe("邮箱不符");
      expect(mMismatch.tone).toBe("warning");
      expect(mMismatch.remoteAccountId).toBe(102);
      expect(mMismatch.conflictAccounts.map((a) => a.id)).toEqual([102]);
      expect(mMismatch.detail).toContain("someone-else@example.com");
      expect(mMismatch.needsLogin).toBe(false);

      // 4. email match with error
      const mEmailErr = result.byEntryId.get("l-email-err")!;
      expect(mEmailErr.matchKind).toBe("email");
      expect(mEmailErr.category).toBe("error");
      expect(mEmailErr.label).toBe("中转异常");
      expect(mEmailErr.remoteAccountId).toBe(103);
      expect(mEmailErr.needsLogin).toBe(true);

      // 5. ambiguous multi-match
      const mAmbig = result.byEntryId.get("l-ambiguous")!;
      expect(mAmbig.matchKind).toBe("ambiguous");
      expect(mAmbig.category).toBe("conflict");
      expect(mAmbig.label).toBe("多账号冲突");
      expect(mAmbig.conflictAccounts.map((a) => a.id)).toEqual([104, 105]);
      expect(mAmbig.detail).toContain("#104 Dup A");
      expect(mAmbig.detail).toContain("#105 Dup B");
      expect(mAmbig.needsLogin).toBe(false);

      // 6. last_id fallback when remote has no email
      const mLastId = result.byEntryId.get("l-last-id-ok")!;
      expect(mLastId.matchKind).toBe("last_id");
      expect(mLastId.category).toBe("paused");
      expect(mLastId.label).toBe("已暂停调度");
      expect(mLastId.remoteAccountId).toBe(106);
      expect(mLastId.needsLogin).toBe(false);

      // 7. last_id NOT used when remote carries a different email
      const mLastIdSkip = result.byEntryId.get("l-last-id-skip")!;
      expect(mLastIdSkip.matchKind).toBe("not_found");
      expect(mLastIdSkip.category).toBe("missing");
      expect(mLastIdSkip.needsLogin).toBe(true);

      // 8. plain not_found
      const mNotFound = result.byEntryId.get("l-not-found")!;
      expect(mNotFound.matchKind).toBe("not_found");
      expect(mNotFound.category).toBe("missing");
      expect(mNotFound.label).toBe("未入库");
      expect(mNotFound.tone).toBe("neutral");
      expect(mNotFound.needsLogin).toBe(true);

      // 9. duplicate local emails both match #108 cleanly
      const mDup1 = result.byEntryId.get("l-dup-local-1")!;
      const mDup2 = result.byEntryId.get("l-dup-local-2")!;
      expect(mDup1.matchKind).toBe("email");
      expect(mDup2.matchKind).toBe("email");
      expect(mDup1.remoteAccountId).toBe(108);
      expect(mDup2.remoteAccountId).toBe(108);
      expect(mDup1.category).toBe("limited");

      // 10. remoteOnly excludes referenced IDs (101..106, 108) and includes unreferenced 107 + 200..205 sorted by severity & id
      expect(result.remoteOnly.map((item) => item.account.id)).toEqual([
        200, // error
        202, // error
        203, // paused
        204, // limited
        107, // healthy
        201, // healthy
        205, // healthy
      ]);

      // 11. exact summary counts
      expect(result.summary).toEqual({
        remoteTotal: remoteAccounts.length,
        localTotal: localAccounts.length,
        healthyCount: 1, // l-target-ok
        errorCount: 1, // l-email-err
        pausedCount: 1, // l-last-id-ok
        limitedCount: 2, // l-dup-local-1, l-dup-local-2
        missingCount: 3, // l-target-miss, l-last-id-skip, l-not-found
        conflictCount: 2, // l-target-mismatch, l-ambiguous
        needsLoginCount: 4, // l-target-miss, l-email-err, l-last-id-skip, l-not-found
        remoteOnlyCount: 7,
      });
    });

    it("detects email_mismatch when target remote account has multiple distinct emails", () => {
      const local = [
        makeAccount({ id: "l1", email: "a@example.com", target_account_id: 50 }),
      ];
      const remote: RemoteOpenAIAccount[] = [
        {
          id: 50,
          extra: { email: "a@example.com" },
          credentials: { email: "b@example.com" },
          status: "active",
        },
      ];
      const res = computeRemoteAccountSync(local, remote, NOW_MS);
      const match = res.byEntryId.get("l1")!;
      expect(match.matchKind).toBe("email_mismatch");
      expect(match.category).toBe("conflict");
      expect(match.detail).toContain("a@example.com、b@example.com");
      expect(res.remoteOnly).toHaveLength(0);
    });
  });
});
