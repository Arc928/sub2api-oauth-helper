import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "@renderer/App";
import type { ImportStorageReport } from "@shared/types";
import { createMockApi, makeAccount, makeConfig, makeJob, makeState } from "./helpers/mockApi";

function makeJsonFile(data: unknown, name = "backup.json"): File {
  const text = typeof data === "string" ? data : JSON.stringify(data);
  const file = new File([text], name, { type: "application/json" });
  Object.defineProperty(file, "text", {
    value: async () => text,
    configurable: true,
  });
  return file;
}

describe("BackupView & storage recovery contracts", () => {
  it("hides export and disables preview/import when storage has load_error, and restores after recovery", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi({
      storage: { load_error: "状态文件损坏", backup_available: true },
    });

    render(<App api={api} initialView="backup" />);

    await screen.findByTestId("storage-recovery-banner");
    expect(screen.getByRole("alert")).toHaveTextContent("状态文件损坏");
    expect(screen.getByRole("button", { name: "从备份恢复" })).toBeInTheDocument();
    expect(screen.queryByTestId("backup-export-btn")).not.toBeInTheDocument();
    expect(screen.getByTestId("backup-preview-btn")).toBeDisabled();

    // Recover from backup -> state refreshes with clean storage
    api.getState.mockResolvedValueOnce(makeState({ storage: { load_error: "", backup_available: false } }));
    await user.click(screen.getByRole("button", { name: "从备份恢复" }));

    await waitFor(() => {
      expect(screen.queryByTestId("storage-recovery-banner")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("backup-export-btn")).toBeInTheDocument();
    expect(screen.getByTestId("backup-preview-btn")).not.toBeDisabled();
  });

  it("hides restore_backup button when backup_available is false", async () => {
    const { api } = createMockApi({
      storage: { load_error: "权限错误", backup_available: false },
    });

    render(<App api={api} initialView="backup" />);

    await screen.findByTestId("storage-recovery-banner");
    expect(screen.queryByRole("button", { name: "从备份恢复" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重置本地状态" })).toBeInTheDocument();
  });

  it("remembers config secret preference across export scope switches, forces secrets for full backup, and warns on unsaved config", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi();

    render(<App api={api} initialView="backup" />);

    const scopeSelect = await screen.findByLabelText("导出范围");
    const secretsCb = screen.getByLabelText(/包含管理员密钥/);
    const exportBtn = screen.getByTestId("backup-export-btn");

    expect(scopeSelect).toHaveValue("config");
    expect(secretsCb).not.toBeChecked();
    expect(secretsCb).not.toBeDisabled();
    expect(exportBtn).toHaveTextContent("导出配置 JSON（脱敏）");

    // Switch to all -> forces checked & disabled
    await user.selectOptions(scopeSelect, "all");
    expect(secretsCb).toBeChecked();
    expect(secretsCb).toBeDisabled();
    expect(exportBtn).toHaveTextContent("导出完整备份 JSON（含凭据）");

    await user.click(exportBtn);
    expect(api.exportStorageDialog).toHaveBeenLastCalledWith({
      scope: "all",
      include_secrets: true,
    });

    // Switch back to config -> restores false
    await user.selectOptions(scopeSelect, "config");
    expect(secretsCb).not.toBeChecked();
    expect(secretsCb).not.toBeDisabled();

    // Check secrets under config, switch to all, switch back -> remembers true
    await user.click(secretsCb);
    expect(secretsCb).toBeChecked();
    expect(exportBtn).toHaveTextContent("导出配置 JSON（含明文密钥）");

    await user.selectOptions(scopeSelect, "all");
    expect(secretsCb).toBeChecked();
    expect(secretsCb).toBeDisabled();

    await user.selectOptions(scopeSelect, "config");
    expect(secretsCb).toBeChecked();
    expect(secretsCb).not.toBeDisabled();

    await user.click(exportBtn);
    expect(api.exportStorageDialog).toHaveBeenLastCalledWith({
      scope: "config",
      include_secrets: true,
    });

    // Make unsaved config edit in Settings, return to Backup -> warning banner appears
    await user.click(screen.getByRole("button", { name: /连接与策略/ }));
    const urlInput = await screen.findByLabelText("Sub2API 地址");
    await user.clear(urlInput);
    await user.type(urlInput, "https://modified.example.com");

    await user.click(screen.getByRole("button", { name: /配置与备份/ }));
    expect(await screen.findByTestId("backup-unsaved-hint")).toHaveTextContent(
      "当前配置表单有未保存修改，导出将使用最近一次已保存的本地配置。",
    );
  });

  it("links import options by file scope, restores prior restore_config on leaving pure config, handles bad JSON in Chinese, and drops stale async reads", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi();

    render(<App api={api} initialView="backup" />);

    const fileInput = (await screen.findByLabelText("备份或配置文件")) as HTMLInputElement;
    const restoreConfigCb = screen.getByLabelText("恢复连接与默认配置");
    const keepKeyCb = screen.getByLabelText("导入文件密钥为空时保留本地现有密钥");
    const importAccountsCb = screen.getByLabelText("导入账号队列");
    const strategySelect = screen.getByLabelText("重复邮箱策略");

    // Initial state: restoreConfig = false, keepKey disabled
    expect(restoreConfigCb).not.toBeChecked();
    expect(keepKeyCb).toBeDisabled();
    expect(importAccountsCb).toBeChecked();

    // Concurrent reads: slow file resolves AFTER pure config file -> stale slow read must be ignored
    let resolveSlow!: (val: string) => void;
    const slowFile = new File(["{}"], "slow.json", { type: "application/json" });
    Object.defineProperty(slowFile, "text", {
      value: () => new Promise<string>((resolve) => { resolveSlow = resolve; }),
      configurable: true,
    });
    const pureConfigFile = makeJsonFile(
      { version: 1, scope: "config", secrets_redacted: true, config: { base_url: "https://a.example" } },
      "cfg.json",
    );

    fireEvent.change(fileInput, { target: { files: [slowFile] } });
    fireEvent.change(fileInput, { target: { files: [pureConfigFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("backup-file-badge")).toHaveTextContent("纯配置（已脱敏）");
    });

    await act(async () => {
      resolveSlow(JSON.stringify({ config: {}, accounts: [{ email: "stale@example.com" }] }));
      await Promise.resolve();
    });

    expect(restoreConfigCb).toBeChecked();
    expect(keepKeyCb).not.toBeDisabled();
    expect(importAccountsCb).not.toBeChecked();
    expect(importAccountsCb).toBeDisabled();
    expect(strategySelect).toBeDisabled();

    // Case 1: leaving pure config -> full backup restores prior false
    const fullFile = makeJsonFile(
      { config: { base_url: "https://full.example" }, accounts: [{ email: "ok@example.com" }] },
      "full.json",
    );
    fireEvent.change(fileInput, { target: { files: [fullFile] } });
    await waitFor(() => {
      expect(screen.getByTestId("backup-file-badge")).toHaveTextContent("完整备份（含 1 个账号）");
    });
    expect(restoreConfigCb).not.toBeChecked();
    expect(keepKeyCb).toBeDisabled();
    expect(importAccountsCb).toBeChecked();
    expect(importAccountsCb).not.toBeDisabled();
    expect(strategySelect).not.toBeDisabled();

    // Case 2: initial true -> pure config -> manual uncheck -> second pure config -> full backup restores original true
    await user.click(restoreConfigCb);
    expect(restoreConfigCb).toBeChecked();

    fireEvent.change(fileInput, { target: { files: [pureConfigFile] } });
    await waitFor(() => {
      expect(importAccountsCb).toBeDisabled();
    });
    expect(restoreConfigCb).toBeChecked();

    await user.click(restoreConfigCb);
    expect(restoreConfigCb).not.toBeChecked();

    const pureConfigFile2 = makeJsonFile(
      { version: 1, scope: "config", secrets_redacted: true, config: { base_url: "https://b.example" } },
      "cfg2.json",
    );
    fireEvent.change(fileInput, { target: { files: [pureConfigFile2] } });
    await waitFor(() => {
      expect(restoreConfigCb).toBeChecked();
    });

    fireEvent.change(fileInput, { target: { files: [fullFile] } });
    await waitFor(() => {
      expect(importAccountsCb).not.toBeDisabled();
    });
    expect(restoreConfigCb).toBeChecked();
    expect(keepKeyCb).not.toBeDisabled();

    // Case 3: malformed JSON displays Chinese message without SyntaxError & restores prior false when leaving pure config
    await user.click(restoreConfigCb);
    expect(restoreConfigCb).not.toBeChecked();
    fireEvent.change(fileInput, { target: { files: [pureConfigFile] } });
    await waitFor(() => expect(restoreConfigCb).toBeChecked());

    const badJsonFile = makeJsonFile("{broken json", "broken.json");
    fireEvent.change(fileInput, { target: { files: [badJsonFile] } });
    await waitFor(() => {
      expect(screen.getByTestId("backup-msg")).toHaveTextContent(
        "无法解析 JSON 文件，请检查文件内容是否为有效的 JSON 格式。",
      );
    });
    expect(screen.getByTestId("backup-msg").textContent).not.toMatch(/SyntaxError/i);
    expect(restoreConfigCb).not.toBeChecked();
    expect(importAccountsCb).toBeChecked();
  });

  it("renders XSS-safe preview diffs, redacts api_key, highlights cleared warning, clears payload immediately on confirm, resets connection cache, and warns on post-write refresh failure", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi({
      accounts: [makeAccount({ id: "keep", email: "keep@example.com" })],
    });

    // First populate connection cache in Settings so we can verify connection_changed resets it
    api.testSub2APIConnection.mockResolvedValueOnce({
      ok: true,
      resources: {
        groups: { ok: true, items: [{ id: 1, name: "g1" }], count: 1, complete: true },
        proxies: { ok: true, items: [{ id: 2, name: "p1" }], count: 1, complete: true },
        openai_accounts: { ok: true, items: [], count: 0, complete: true },
      },
      groups: [{ id: 1, name: "g1" }],
      proxies: [{ id: 2, name: "p1" }],
      openai_accounts: [],
    });

    render(<App api={api} initialView="settings" />);
    await user.click(await screen.findByRole("button", { name: /测试连接并加载分组/ }));
    await waitFor(() => {
      expect(screen.getByTestId("conn-status-pill")).toHaveTextContent("已连接");
    });

    // Switch to Backup view
    await user.click(screen.getByRole("button", { name: /配置与备份/ }));

    const previewResponse: ImportStorageReport = {
      preview: true,
      has_config: true,
      has_accounts: true,
      scope: "all",
      incoming_account_count: 3,
      will_restore_config: true,
      will_import_accounts: true,
      added: 1,
      overwritten: 1,
      skipped: 1,
      duplicates: ["dup<img src=x>@example.com"],
      blocked: ["lock<script>@example.com"],
      config_summary: {
        will_restore: true,
        changed: true,
        connection_changed: true,
        incoming_base_url: "https://<new>.example",
        incoming_has_api_key: false,
        secrets_redacted: true,
        api_key_action: "cleared",
        changes: [
          {
            field: "base_url",
            label: "Sub2API <地址>",
            before: "https://old.example",
            after: "https://<new>.example",
          },
          { field: "auth_mode", label: "鉴权方式", before: "api_key", after: "bearer" },
          { field: "default_group_ids", label: "默认分组 ID", before: [], after: [1, 4] },
          { field: "auto_fill_credentials", label: "自动填写凭据", before: true, after: false },
          { field: "default_proxy_id", label: "默认出站代理 ID", before: null, after: 0 },
          {
            field: "api_key",
            label: "管理员密钥 / Token",
            before: "raw-secret-never-show",
            after: "未设置（将清空）",
            redacted: true,
          },
        ],
      },
    };
    api.importStorage
      .mockResolvedValueOnce(previewResponse)
      .mockResolvedValueOnce({ ...previewResponse, preview: false });

    const fileInput = screen.getByLabelText("备份或配置文件");
    const backup = {
      version: 1,
      scope: "all",
      config: makeConfig(),
      accounts: [{ email: "keep@example.com" }],
    };
    fireEvent.change(fileInput, { target: { files: [makeJsonFile(backup)] } });
    await waitFor(() => {
      expect(screen.getByTestId("backup-file-badge")).toHaveTextContent("完整备份（含 1 个账号）");
    });

    await user.click(screen.getByLabelText("恢复连接与默认配置"));
    await user.click(screen.getByTestId("backup-preview-btn"));

    const panel = await screen.findByTestId("backup-preview-panel");
    expect(panel.innerHTML).not.toContain("raw-secret-never-show");
    expect(panel.querySelector("script")).toBeNull();
    expect(panel.querySelector("img")).toBeNull();
    expect(panel).toHaveTextContent("Sub2API <地址>");
    expect(panel).toHaveTextContent("Admin API Key (x-api-key)");
    expect(panel).toHaveTextContent("管理员 JWT (Bearer Token)");
    expect(panel).toHaveTextContent("已设置（已脱敏）");
    expect(panel).toHaveTextContent("未设置（将清空）");
    expect(panel).toHaveTextContent("dup<img src=x>@example.com");
    expect(panel).toHaveTextContent("lock<script>@example.com");
    expect(screen.getByTestId("backup-key-note")).toHaveClass("is-warn");

    // Simulate post-write getState() failing
    api.getState.mockRejectedValueOnce(new Error("网络超时"));
    await user.click(screen.getByTestId("backup-confirm-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("backup-msg")).toHaveTextContent(
        /导入完成.*但刷新页面状态失败：网络超时，请手动刷新页面。/,
      );
    });
    // Confirm button & preview panel are immediately gone (cannot double-import)
    expect(screen.queryByTestId("backup-confirm-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("backup-preview-panel")).not.toBeInTheDocument();
    // Connection cache reset because connection_changed === true
    expect(screen.getByTestId("conn-status-pill")).toHaveTextContent("未测试连接");
  });

  it("locks import controls while a job is running and re-enables once finished", async () => {
    const { api, emitJobSnapshot } = createMockApi();
    render(<App api={api} initialView="backup" />);

    const previewBtn = await screen.findByTestId("backup-preview-btn");
    expect(previewBtn).not.toBeDisabled();

    act(() => {
      emitJobSnapshot({
        job: makeJob({ running: true, step: "launching", total_count: 1, current_index: 1 }),
        accounts: [],
      });
    });

    expect(previewBtn).toBeDisabled();
    expect(screen.getByTestId("backup-export-btn")).toBeInTheDocument();

    act(() => {
      emitJobSnapshot({
        job: makeJob({ running: false, step: "done", total_count: 1, completed_count: 1 }),
        accounts: [],
      });
    });

    expect(previewBtn).not.toBeDisabled();
  });

  it("supports native pickBackupFile, preserves connection cache when connection_changed is false, and renders kept_existing / updated previews", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi();

    api.testSub2APIConnection.mockResolvedValueOnce({
      ok: true,
      resources: {
        groups: { ok: true, items: [{ id: 1, name: "g1" }], count: 1, complete: true },
        proxies: { ok: true, items: [{ id: 2, name: "p1" }], count: 1, complete: true },
        openai_accounts: { ok: true, items: [], count: 0, complete: true },
      },
      groups: [{ id: 1, name: "g1" }],
      proxies: [{ id: 2, name: "p1" }],
      openai_accounts: [],
    });

    render(<App api={api} initialView="settings" />);
    await user.click(await screen.findByRole("button", { name: /测试连接并加载分组/ }));
    await waitFor(() => {
      expect(screen.getByTestId("conn-status-pill")).toHaveTextContent("已连接");
    });

    await user.click(screen.getByRole("button", { name: /配置与备份/ }));

    api.pickBackupFile.mockResolvedValueOnce({
      canceled: false,
      file_name: "picked-config.json",
      file_path: "/tmp/picked-config.json",
      content: JSON.stringify({
        version: 1,
        scope: "all",
        config: makeConfig(),
        accounts: [{ email: "a@example.com" }],
      }),
    });

    const keptReport: ImportStorageReport = {
      preview: true,
      has_config: true,
      has_accounts: true,
      scope: "all",
      incoming_account_count: 4,
      will_restore_config: true,
      will_import_accounts: false,
      added: 0,
      overwritten: 0,
      skipped: 0,
      duplicates: [],
      blocked: [],
      config_summary: {
        will_restore: true,
        changed: false,
        connection_changed: false,
        incoming_base_url: "https://sub2api.example.com",
        incoming_has_api_key: false,
        secrets_redacted: true,
        api_key_action: "kept_existing",
        changes: [],
      },
    };
    api.importStorage
      .mockResolvedValueOnce(keptReport)
      .mockResolvedValueOnce({ ...keptReport, preview: false });

    await user.click(screen.getByRole("button", { name: "选择备份文件" }));
    await waitFor(() => {
      expect(screen.getByTestId("backup-file-badge")).toHaveTextContent("完整备份（含 1 个账号）");
    });

    await user.click(screen.getByLabelText("恢复连接与默认配置"));
    await user.click(screen.getByLabelText("导入账号队列"));
    await user.click(screen.getByTestId("backup-preview-btn"));

    const panel = await screen.findByTestId("backup-preview-panel");
    expect(panel).toHaveTextContent("将保留本地现有密钥");
    expect(panel).toHaveTextContent("无字段变更");
    expect(panel).toHaveTextContent("本次跳过账号导入（文件内含 4 个账号）");
    expect(screen.getByTestId("backup-key-note")).toHaveClass("is-ok");

    await user.click(screen.getByTestId("backup-confirm-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("backup-confirm-btn")).not.toBeInTheDocument();
    });
    // Connection cache preserved because connection_changed === false
    expect(screen.getByTestId("conn-status-pill")).toHaveTextContent("已连接");
  });

  it("applies pure-config defaults when clicking preview before the initial async file read finishes", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi();
    render(<App api={api} initialView="backup" />);

    const fileInput = await screen.findByLabelText("备份或配置文件");
    const resolvers: Array<(value: string) => void> = [];
    const slowPureConfigFile = new File(["{}"], "slow-config.json", { type: "application/json" });
    Object.defineProperty(slowPureConfigFile, "text", {
      value: () =>
        new Promise<string>((resolve) => {
          resolvers.push(resolve);
        }),
      configurable: true,
    });

    const purePayload = {
      version: 1,
      scope: "config",
      secrets_redacted: true,
      config: { base_url: "https://early-preview.example" },
    };

    fireEvent.change(fileInput, { target: { files: [slowPureConfigFile] } });
    // User clicks preview immediately before initial file read completes
    await user.click(screen.getByTestId("backup-preview-btn"));

    // Resolve preview's read first, then initial read later
    await act(async () => {
      resolvers[1](JSON.stringify(purePayload));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(api.importStorage).toHaveBeenCalledWith(
        expect.objectContaining({
          backup: purePayload,
          restore_config: true,
          import_accounts: false,
          preview: true,
        }),
      );
    });

    // Stale initial read resolving later must not clear the preview summary message
    await act(async () => {
      resolvers[0](JSON.stringify(purePayload));
      await Promise.resolve();
    });

    expect(screen.getByTestId("backup-msg")).toHaveTextContent(/预览完成/);
    expect(screen.getByLabelText("恢复连接与默认配置")).toBeChecked();
  });
});
