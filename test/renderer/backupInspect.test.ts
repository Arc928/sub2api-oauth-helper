import { describe, expect, it } from "vitest";
import {
  hasUnsavedConfigChanges,
  inspectBackupPayload,
  normalizeBaseUrl,
  uniquePositiveIds,
} from "@shared/backupInspect";
import { DEFAULT_CONFIG, type Sub2APIConfig } from "@shared/types";

describe("shared backupInspect utilities", () => {
  it("classifies full backup, legacy state.json, wrapped pure configs, and bare configs including headless_login", () => {
    const full = inspectBackupPayload({
      version: 1,
      scope: "all",
      config: { base_url: "https://sub.example.com", api_key: "sk-123" },
      accounts: [{ email: "a@example.com" }, { email: "b@example.com" }],
    });
    expect(full).toMatchObject({
      ok: true,
      scope: "all",
      accountCount: 2,
      hasApiKey: true,
      isBare: false,
    });
    expect(full.ok && full.label).toMatch(/完整备份.*2/);

    const legacy = inspectBackupPayload({ config: { base_url: "" }, accounts: [] });
    expect(legacy).toMatchObject({
      ok: true,
      scope: "all",
      accountCount: 0,
      hasApiKey: false,
    });

    const cfgRedacted = inspectBackupPayload({
      version: 1,
      scope: "config",
      secrets_redacted: true,
      config: { base_url: "https://sub.example.com", api_key: "" },
    });
    expect(cfgRedacted).toMatchObject({
      ok: true,
      scope: "config",
      hasApiKey: false,
      secretsRedacted: true,
      label: "纯配置（已脱敏）",
    });

    const cfgPlain = inspectBackupPayload({
      version: 1,
      scope: "config",
      secrets_redacted: false,
      config: { base_url: "https://sub.example.com", api_key: "secret" },
      accounts: null,
    });
    expect(cfgPlain).toMatchObject({
      ok: true,
      scope: "config",
      hasApiKey: true,
      secretsRedacted: false,
      label: "纯配置（含密钥）",
    });

    const bare = inspectBackupPayload({
      base_url: "https://sub.example.com",
      headless_login: false,
      auto_fill_credentials: true,
      default_concurrency: 5,
    });
    expect(bare).toEqual({
      ok: true,
      scope: "config",
      label: "纯配置对象（无密钥）",
      accountCount: 0,
      hasApiKey: false,
      secretsRedacted: false,
      isBare: true,
      error: "",
    });
  });

  it("reports Chinese errors for invalid payloads, conflicts, and unknown fields", () => {
    for (const invalid of [null, [], "str", 123, true]) {
      const res = inspectBackupPayload(invalid);
      expect(res).toEqual({
        ok: false,
        error: "备份文件格式无效：根节点必须是 JSON 对象。",
      });
    }

    expect(inspectBackupPayload({})).toMatchObject({
      ok: false,
      error: expect.stringMatching(/为空对象/),
    });
    expect(inspectBackupPayload({ base_url: "https://x.com", extra_key: 1 })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/未识别字段.*extra_key/),
    });
    expect(inspectBackupPayload({ version: 1, base_url: "https://x.com" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/未识别字段.*version/),
    });

    for (const badVersion of [0, 2, "1", true, null, 1.5]) {
      expect(inspectBackupPayload({ version: badVersion, config: {} })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/不支持此备份版本/),
      });
    }

    expect(inspectBackupPayload({ scope: "partial", config: {} })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/不支持此备份范围/),
    });
    expect(inspectBackupPayload({ scope: "config", config: {}, accounts: [] })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/不应包含账号列表/),
    });
    expect(inspectBackupPayload({ scope: "all", config: {} })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/缺少账号列表/),
    });
    expect(inspectBackupPayload({ scope: "all", config: {}, accounts: null })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/缺少账号列表/),
    });
    expect(inspectBackupPayload({ config: "bad" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/config 字段必须是 JSON 对象/),
    });
    expect(inspectBackupPayload({ config: {}, accounts: "bad" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/accounts 字段必须是数组/),
    });
  });

  it("detects unsaved changes with ordered deduplicated default_group_ids and normalized base_url", () => {
    const saved: Sub2APIConfig = {
      ...DEFAULT_CONFIG,
      base_url: "https://sub2api.example.com",
      api_key: "sk-live",
      default_group_ids: [1, 2],
      default_proxy_id: 5,
      local_browser_proxy: "http://127.0.0.1:7890",
    };

    expect(normalizeBaseUrl("https://sub2api.example.com///")).toBe("https://sub2api.example.com");
    expect(uniquePositiveIds([1, 2, 1, -3, 0, true, 4])).toEqual([1, 2, 4]);

    // Trailing slash & duplicate group ID preserving order do not mark dirty
    expect(
      hasUnsavedConfigChanges(saved, {
        ...saved,
        base_url: "https://sub2api.example.com/",
        default_group_ids: [1, 2, 1],
      }),
    ).toBe(false);

    // Group order change marks dirty
    expect(
      hasUnsavedConfigChanges(saved, {
        ...saved,
        default_group_ids: [2, 1],
      }),
    ).toBe(true);

    // Toggling headless_login marks dirty
    expect(
      hasUnsavedConfigChanges(saved, {
        ...saved,
        headless_login: false,
      }),
    ).toBe(true);

    // Proxy reset to null marks dirty
    expect(
      hasUnsavedConfigChanges(saved, {
        ...saved,
        default_proxy_id: null,
      }),
    ).toBe(true);
  });
});
