import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type BatchSnapshot } from "../../src/shared/types";
import { StateStore, StorageError, StorageLoadError } from "../../src/main/storage";
import { config, deferred, email, result, secret, useTempFiles } from "./fixtures";

const temp = useTempFiles();
const request = { email, password: "  test pw  ", totp_secret: secret };

async function state(options?: ConstructorParameters<typeof StateStore>[1]) {
  const store = new StateStore(join(await temp(), "private", "state.json"), options);
  await store.load();
  return store;
}

it("persists state, materializes defaults, and uses restrictive modes", async () => {
  const store = await state();
  expect(await store.updateConfig({ ...config, base_url: " https://sub2api.example// " })).toEqual(config);
  const entry = await store.addAccount({ ...request, email: " " + email + " ", totp_secret: " jbsw y3dp-ehpk 3pxp " });
  await store.recordRunResult(entry.id, result({ status: "success", stage: "written", account_id: 73 }));
  await store.updateAccount(entry.id, { display_name: " plus " });
  const restarted = new StateStore(store.filePath);
  await restarted.load();
  expect(restarted.getConfig()).toEqual(config);
  expect(restarted.getAccount(entry.id)).toMatchObject({
    email, password: request.password, totp_secret: secret, display_name: "plus",
    last_status: "success", last_sub2api_account_id: 73,
  });
  if (process.platform !== "win32") {
    expect((await fs.stat(store.filePath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(store.backupPath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(dirname(store.filePath))).mode & 0o777).toBe(0o700);
  }
  expect(await store.deleteAccount(entry.id)).toBe(true);
  expect(store.snapshotAccounts()).toEqual([]);
});

it("never publishes a failed primary rename and removes the temp file", async () => {
  let shouldFail = false;
  const rename = vi.fn<typeof fs.rename>(async (from, to) => {
    if (shouldFail && String(to).endsWith("state.json")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    await fs.rename(from, to);
  });
  const store = await state({ filesystem: { ...fs, rename } });
  await store.updateConfig(config);
  const entry = await store.addAccount(request);
  const before = await fs.readFile(store.filePath);
  shouldFail = true;
  await expect(store.deleteAccount(entry.id)).rejects.toBeInstanceOf(StorageError);
  await expect(store.updateConfig(DEFAULT_CONFIG)).rejects.toThrow(/ENOSPC/);
  await expect(store.addAccountsBatch([{ ...request, email: "new@example.com" }])).rejects.toThrow(/ENOSPC/);
  expect(store.snapshotAccounts()).toEqual([entry]);
  expect(store.getConfig()).toEqual(config);
  expect(await fs.readFile(store.filePath)).toEqual(before);
  expect((await fs.readdir(dirname(store.filePath))).sort()).toEqual(["state.json", "state.json.bak"]);
});

it("preserves stored account fields for undefined values and still applies explicit clearing", async () => {
  const store = await state();
  const entry = await store.addAccount({ ...request, priority: 23, mode: "reauth", group_ids: [4] });
  const updated = await store.updateAccount(entry.id, {
    email: "next@ex.co", password: undefined, priority: undefined, mode: undefined, group_ids: null,
  });
  expect(updated).toEqual({ ...entry, email: "next@ex.co", group_ids: [] });
  const restarted = new StateStore(store.filePath);
  await restarted.load();
  expect(restarted.getAccount(entry.id)).toEqual(updated);
});

it.each(["EPERM", "EROFS", "ENOTSUP"])("saves on POSIX mounts that reject chmod with %s", async (code) => {
  const chmod = vi.fn<typeof fs.chmod>().mockRejectedValue(Object.assign(new Error(), { code }));
  const store = await state({ filesystem: { ...fs, chmod }, platform: "darwin" });
  await expect(store.updateConfig(config)).resolves.toEqual(config);
  expect(chmod).toHaveBeenCalledExactlyOnceWith(dirname(store.filePath), 0o700);
  expect(await fs.readFile(store.backupPath)).toEqual(await fs.readFile(store.filePath));
});

it.each(["EPERM", "EBUSY"])("retries a transient Windows %s from rename", async (code) => {
  const rename = vi.fn(fs.rename).mockRejectedValueOnce(Object.assign(new Error(), { code }));
  const store = await state({ filesystem: { ...fs, rename }, platform: "win32" });
  await store.updateConfig(config);
  expect(rename).toHaveBeenCalledTimes(3);
  expect(await fs.readFile(store.backupPath)).toEqual(await fs.readFile(store.filePath));
});

it("publishes a committed primary if the best-effort backup fails", async () => {
  const rename = vi.fn<typeof fs.rename>(async (from, to) => {
    if (String(to).endsWith(".bak")) throw new Error("full");
    await fs.rename(from, to);
  });
  const store = await state({ filesystem: { ...fs, rename } });
  const entry = await store.addAccount(request);
  expect(store.snapshotAccounts()).toEqual([entry]);
  expect(store.getStorageStatus()).toEqual({ backup_available: false, load_error: "" });
});

it.each([
  Buffer.from("not JSON"),
  Buffer.from('{"config":{"auth_mode":"invalid"},"accounts":[]}'),
  Buffer.from([255]),
])("archives corrupt primary bytes and restores the latest backup", async (bad) => {
  const store = await state();
  await store.updateConfig(config);
  const entry = await store.addAccount(request);
  expect(await fs.readFile(store.backupPath)).toEqual(await fs.readFile(store.filePath));
  await fs.writeFile(store.filePath, bad);
  const link = vi.fn(fs.link);
  const reopened = new StateStore(store.filePath, { filesystem: { ...fs, link } });
  await reopened.load();
  expect(reopened.getStorageStatus()).toMatchObject({ backup_available: true, load_error: expect.any(String) });
  await expect(reopened.deleteAccountsBatch([])).rejects.toBeInstanceOf(StorageLoadError);
  expect(await fs.readFile(store.filePath)).toEqual(bad);
  const { archived_file } = await reopened.recover("restore_backup");
  expect(archived_file).toMatch(/^state\.json\.unreadable\./);
  expect(link).toHaveBeenCalledWith(store.filePath, join(dirname(store.filePath), archived_file!));
  expect(await fs.readFile(join(dirname(store.filePath), archived_file!))).toEqual(bad);
  expect(reopened.getConfig()).toEqual(config);
  expect(reopened.listAccounts()).toEqual([entry]);
});

it.each(["EPERM", "EXDEV", "ENOTSUP"])("archives with Windows copyFile when link returns %s", async (code) => {
  const dir = await temp();
  const filePath = join(dir, "state.json");
  await fs.writeFile(filePath, "invalid");
  const link = vi.fn().mockRejectedValue(Object.assign(new Error(), { code }));
  const copyFile = vi.fn(fs.copyFile);
  const store = new StateStore(filePath, { filesystem: { ...fs, link, copyFile }, platform: "win32" });
  const { archived_file } = await store.recover("reset");
  expect(copyFile).toHaveBeenCalledOnce();
  expect(await fs.readFile(join(dir, archived_file!), "utf8")).toBe("invalid");
  expect(store.getStorageStatus().load_error).toBe("");
  expect(store.getConfig()).toEqual(DEFAULT_CONFIG);
});

it("offers recovery when the primary is missing and leaves no archive after restore", async () => {
  const store = await state();
  await store.updateConfig(config);
  await fs.unlink(store.filePath);
  const restart = new StateStore(store.filePath);
  await restart.load();
  expect(restart.getStorageStatus().load_error).toMatch(/找不到/);
  expect(await restart.recover("restore_backup")).toEqual({ archived_file: null });
});

it("returns independent committed snapshots during a slow write and serializes concurrent writes", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  let block = false;
  const rename = vi.fn<typeof fs.rename>(async (from, to) => {
    if (block && String(to).endsWith("state.json")) {
      entered.resolve();
      await release.promise;
    }
    await fs.rename(from, to);
  });
  const store = await state({ filesystem: { ...fs, rename } });
  const first = await store.addAccount(request);
  block = true;
  const added = store.addAccount({ ...request, email: "new@ex.co" });
  const changed = store.updateAccount(first.id, { priority: 12 });
  try {
    await entered.promise;
    const snapshot = store.snapshotAccounts();
    expect(snapshot).toEqual([first]);
    snapshot[0].priority = 100;
    expect(store.snapshotAccounts()).toEqual([first]);
  } finally {
    release.resolve();
  }
  const [second, updated] = await Promise.all([added, changed]);
  expect(store.listAccounts()).toEqual([updated, second]);
});

it("deletes a batch in storage order with a single primary write", async () => {
  const rename = vi.fn(fs.rename);
  const store = await state({ filesystem: { ...fs, rename } });
  const [first, keep, last] = await store.addAccountsBatch(["first", "keep", "last"].map((name) => ({
    ...request, email: name + "@ex.co",
  })));
  rename.mockClear();
  expect(await store.deleteAccountsBatch(["missing"])).toEqual([]);
  expect(rename).not.toHaveBeenCalled();
  expect(await store.deleteAccountsBatch([last.id, first.id, last.id])).toEqual([first.id, last.id]);
  expect(rename.mock.calls.map(([, target]) => basename(String(target)))).toEqual(["state.json", "state.json.bak"]);
  expect(store.listAccounts()).toEqual([keep]);
});

it("reconciles batch statuses against the matching run and requeues interrupted items", async () => {
  const store = await state();
  const [first, second] = await store.addAccountsBatch([request, { ...request, email: "second@ex.co" }]);
  const batch: BatchSnapshot = {
    run_id: "current", step: "launching", base_url: config.base_url,
    items: [first, second].map((entry) => ({ entry_id: entry.id, email: entry.email, status: "running", account_id: null, message: "" })),
    missing_ids: [], blocked_ids: [], duplicate_ids: [],
  };
  await store.saveBatch(batch);
  await store.recordRunResult(first.id, result({ run_id: "current", status: "success", stage: "written", account_id: 7 }));
  await store.recordRunResult(second.id, result({ run_id: "old", status: "success", stage: "written", account_id: 8 }));
  expect(store.getBatch()?.items.map(({ status, account_id }) => [status, account_id])).toEqual([["success", 7], ["pending", null]]);
});

it("exports scoped secrets and a local timestamp at second precision", async () => {
  const store = await state({ now: () => new Date(2026, 11, 8, 13, 20, 5, 923) });
  await store.updateConfig(config);
  const account = await store.addAccount(request);
  expect(store.exportState("all")).toMatchObject({
    version: 1, scope: "all", secrets_redacted: false, accounts: [account], config,
    exported_at: expect.stringMatching(/^2026-12-08T13:20:05[+-]\d\d:\d\d$/),
  });
  expect(store.exportState("config", false)).toMatchObject({ scope: "config", secrets_redacted: true, config: { api_key: "" } });
  expect(store.exportState("config", false)).not.toHaveProperty("accounts");
  expect(() => store.exportState("all", false)).toThrow(/不支持脱敏/);
});

it.each(["all", "config", "bare", "legacy"])("imports %s and only persists when applied", async (format) => {
  const store = await state();
  await store.updateConfig(config);
  const imported = { ...config, base_url: " https://other.example/ ", default_proxy_id: 0, headless_login: false };
  const backup = format === "bare" ? imported : format === "legacy" ? { config: imported, accounts: [] } :
    { version: 1, scope: format, config: imported, ...(format === "all" ? { accounts: [] } : {}) };
  const preview = await store.importState(backup, "skip", true, true, new Set());
  expect(preview.config_summary.changes).toContainEqual({ field: "headless_login", label: "后台静默登录", before: true, after: false });
  expect(store.getConfig()).toEqual(config);
  await store.importState(backup, "skip", false, true, new Set());
  expect(store.getConfig()).toMatchObject({ base_url: "https://other.example", default_proxy_id: null, headless_login: false });
});

it.each([
  [{ config: {}, version: true }, /版本/],
  [{ config: {}, version: 2 }, /版本/],
  [{ config: {}, scope: "bogus" }, /范围/],
  [{ config: {}, scope: "config", accounts: [] }, /不应包含/],
  [{ config: {}, scope: "all" }, /缺少账号/],
  [{ unknown: true }, /格式无效/],
  [{}, /格式无效/],
])("rejects invalid backup %j", async (backup, error) => {
  const store = await state();
  await expect(store.importState(backup, "skip", true, true, new Set())).rejects.toThrow(error);
});

it("redacts key diffs and supports keeping, clearing, setting, and updating keys", async () => {
  const store = await state();
  const incoming = (apiKey: string, keep: boolean, preview = true) =>
    store.importState({ config: { ...config, api_key: apiKey }, secrets_redacted: !apiKey }, "skip", preview, true, new Set(), true, keep);
  expect((await incoming("abc", true)).config_summary).toMatchObject({
    api_key_action: "set", changes: expect.arrayContaining([{ field: "api_key", label: "管理员密钥 / Token", before: "未设置", after: "已设置", redacted: true }]),
  });
  await store.updateConfig(config);
  expect((await incoming("", true)).config_summary).toMatchObject({ api_key_action: "kept_existing", changed: false });
  const updated = (await incoming("different-secret", true)).config_summary;
  expect(updated).toMatchObject({ api_key_action: "updated", changes: [{ field: "api_key", before: "已设置", after: "已设置（将更新）" }] });
  expect(JSON.stringify(updated)).not.toMatch(/different-secret|test-admin/);
  expect((await incoming("", false, false)).config_summary).toMatchObject({ api_key_action: "cleared", changes: [{ after: "未设置（将清空）" }] });
  expect(store.getConfig().api_key).toBe("");
});

it.each([
  ["target_account_id", true], ["sub2api_proxy_id", 0], ["concurrency", "3"], ["priority", 10001],
  ["group_ids", [true]], ["group_ids", [0]],
])("rejects strict backup account value %s=%j", async (field, value) => {
  const store = await state();
  const accounts = [{ ...request, id: "legacy", [field]: value }];
  await expect(store.importState({ config, accounts }, "skip", true, false, new Set())).rejects.toThrow(/无效/);
});

it.each(["default_proxy_id", "default_concurrency", "default_priority", "default_group_ids"])("rejects boolean backup %s", async (field) => {
  const store = await state();
  await expect(store.importState({ config: { [field]: field === "default_group_ids" ? [true] : true } }, "skip", true, true, new Set()))
    .rejects.toThrow(/无效/);
});

it("loads legacy account fields independently of strict backup validation", async () => {
  const dir = await temp();
  const filePath = join(dir, "state.json");
  const backup = { config: { default_proxy_id: 0 }, accounts: [{
    id: "old", email: "", password: "", target_account_id: 0, group_ids: [-1],
    concurrency: 1001, priority: -1, totp_secret: "invalid!",
  }] };
  await fs.writeFile(filePath, JSON.stringify(backup));
  const store = new StateStore(filePath);
  await store.load();
  expect(store.getStorageStatus().load_error).toBe("");
  expect(store.getConfig().default_proxy_id).toBeNull();
  expect(store.getAccount("old")).toMatchObject(backup.accounts[0]);
  await expect(store.importState(backup, "skip", true, false, new Set())).rejects.toThrow(/无效/);
});

it("honors all duplicate strategies and protects pending and reconciliation entries", async () => {
  const store = await state();
  const [pending, reconciling, regular] = await store.addAccountsBatch(["one", "two", "three"].map((name) => ({
    ...request, email: name + "@ex.co",
  })));
  await store.recordRunResult(reconciling.id, result());
  const accounts = [pending, reconciling, regular].map((item) => ({ ...item, email: item.email.toUpperCase(), password: "changed" }));
  const backup = { config, accounts };
  expect(await store.importState(backup, "skip", true, false, new Set())).toMatchObject({ added: 0, skipped: 3 });
  expect(await store.importState(backup, "overwrite", false, false, new Set([pending.id]))).toMatchObject({
    overwritten: 1, skipped: 2, blocked: [pending.email, reconciling.email],
  });
  expect(store.getAccount(pending.id)?.password).toBe(request.password);
  expect(store.getAccount(regular.id)?.password).toBe("changed");
  expect(await store.importState(backup, "keep_both", false, false, new Set())).toMatchObject({ added: 3, skipped: 0 });
  expect(new Set(store.listAccounts().map((item) => item.id)).size).toBe(6);
});
