import { expect, it } from "vitest";
import { hasUnsavedConfigChanges, inspectBackupPayload } from "@shared/backupInspect";
import { DEFAULT_CONFIG } from "@shared/types";

it("distinguishes account backups from wrapped and bare configs before import", () => {
  const config = { base_url: "https://sub.example.com", api_key: "secret" };
  expect(inspectBackupPayload({ version: 1, scope: "all", config, accounts: [{}, {}] })).toMatchObject({
    ok: true, scope: "all", accountCount: 2, hasApiKey: true, label: expect.stringMatching(/完整备份.*2/),
  });
  expect(inspectBackupPayload({ config: {}, accounts: [] })).toMatchObject({
    ok: true, scope: "all", accountCount: 0, hasApiKey: false,
  });
  expect(inspectBackupPayload({ version: 1, scope: "config", secrets_redacted: true, config: { api_key: "" } }))
    .toMatchObject({ ok: true, scope: "config", hasApiKey: false, secretsRedacted: true, label: "纯配置（已脱敏）" });
  expect(inspectBackupPayload({ scope: "config", config, accounts: null }))
    .toMatchObject({ ok: true, scope: "config", hasApiKey: true, label: "纯配置（含密钥）" });
  expect(inspectBackupPayload({ headless_login: false, default_concurrency: 5 }))
    .toMatchObject({ ok: true, scope: "config", isBare: true, hasApiKey: false });
});

it("explains malformed backups without treating an invalid wrapper as a bare config", () => {
  const invalid: [unknown, RegExp][] = [
    [null, /根节点/], [[], /根节点/], ["str", /根节点/], [{}, /为空对象/],
    [{ base_url: "https://x.com", extra_key: 1 }, /未识别字段.*extra_key/],
    [{ version: 1, base_url: "https://x.com" }, /未识别字段.*version/],
    [{ config: {}, version: 2 }, /不支持此备份版本/],
    [{ config: {}, version: "1" }, /不支持此备份版本/],
    [{ config: {}, scope: "partial" }, /不支持此备份范围/],
    [{ config: {}, scope: "config", accounts: [] }, /不应包含账号列表/],
    [{ config: {}, scope: "all" }, /缺少账号列表/],
    [{ config: {}, scope: "all", accounts: null }, /缺少账号列表/],
    [{ config: "bad" }, /config 字段必须是 JSON 对象/],
    [{ config: {}, accounts: "bad" }, /accounts 字段必须是数组/],
  ];
  for (const [payload, error] of invalid) {
    expect(inspectBackupPayload(payload), JSON.stringify(payload)).toMatchObject({
      ok: false, error: expect.stringMatching(error),
    });
  }
});

it("ignores equivalent addresses and repeated groups but detects reordered groups and a cleared proxy", () => {
  const saved = { ...DEFAULT_CONFIG, base_url: "https://sub.example.com", default_group_ids: [1, 2], default_proxy_id: 5 };
  expect(hasUnsavedConfigChanges(saved, {
    ...saved, base_url: "https://sub.example.com///", default_group_ids: [1, 2, 1, 0, -3],
  })).toBe(false);
  expect(hasUnsavedConfigChanges(saved, { ...saved, default_group_ids: [2, 1] })).toBe(true);
  expect(hasUnsavedConfigChanges(saved, { ...saved, default_proxy_id: null })).toBe(true);
});
