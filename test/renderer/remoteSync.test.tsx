/// <reference lib="es2024.promise" />
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncOpenAIAccountsResponse } from "@shared/types";
import { App } from "@renderer/App";
import { createMockApi, makeAccount, makeConfig, makeJob, makeState } from "./helpers/mockApi";

function makeJsonFile(content: unknown, name = "backup.json"): File {
  const serialized = typeof content === "string" ? content : JSON.stringify(content);
  const file = new File([serialized], name, { type: "application/json" });
  Object.defineProperty(file, "text", {
    value: async () => serialized,
    configurable: true,
  });
  return file;
}

describe("Remote OpenAI OAuth status sync integration", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("1. syncs remote statuses into dedicated column without mutating local status, results, or top KPIs", async () => {
    const futureReset = new Date(Date.now() + 3_600_000).toISOString();

    const accounts = [
      makeAccount({
        id: "a-ok",
        email: "ok@example.com",
        last_status: "error",
        last_message: "本地旧失败记录",
      }),
      makeAccount({
        id: "a-err",
        email: "err@example.com",
        last_status: "success",
        last_message: "本地上次成功",
        last_sub2api_account_id: 20,
      }),
      makeAccount({
        id: "a-paused",
        email: "paused@example.com",
        last_status: "",
      }),
      makeAccount({
        id: "a-limited",
        email: "limited@example.com",
        last_status: "success",
      }),
      makeAccount({
        id: "a-missing",
        email: "missing@example.com",
        last_status: "",
      }),
      makeAccount({
        id: "a-conflict",
        email: "conflict@example.com",
        last_status: "",
      }),
    ];

    const { api } = createMockApi({ accounts });
    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce({
      base_url: "https://sub2api.example.com",
      synced_at: "2026-12-10 20:30:00",
      groups: [{ id: 3, name: "生产组" }],
      accounts: [
        {
          id: 11,
          name: "Relay OK",
          group_ids: [3, 42],
          current_concurrency: 0,
          concurrency: 3,
          priority: 0,
          extra: {
            email: "ok@example.com", codex_5h_used_percent: 0, codex_7d_used_percent: 82.5,
            codex_7d_reset_at: futureReset,
          },
          status: "active",
          schedulable: true,
          credentials: { plan_type: "plus" },
        },
        {
          id: 12,
          name: "Relay Err",
          extra: { email: "err@example.com" },
          status: "error",
          error_message: "invalid_grant: token revoked",
        },
        {
          id: 13,
          name: "Relay Paused",
          extra: { email: "paused@example.com" },
          status: "active",
          schedulable: false,
        },
        {
          id: 14,
          name: "Relay Limited",
          extra: { email: "limited@example.com" },
          status: "active",
          rate_limit_reset_at: futureReset,
        },
        { id: 15, name: "Dup One", email: "conflict@example.com", status: "active" },
        { id: 16, name: "Dup Two", email: "conflict@example.com", status: "active" },
      ],
    });

    render(<App api={api} />);

    await screen.findByRole("columnheader", { name: "中转站状态" });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(1);

    const syncBar = await screen.findByTestId("remote-sync-bar");
    expect(syncBar).toHaveTextContent("中转站已同步");
    expect(syncBar).toHaveTextContent("https://sub2api.example.com");
    expect(syncBar).toHaveTextContent("2026-12-10 20:30:00");
    expect(syncBar).toHaveTextContent("中转站共 6 个");
    expect(screen.getByRole("columnheader", { name: "中转站状态" })).toBeInTheDocument();

    const table = screen.getByRole("table");
    const rowOk = within(table).getByText("ok@example.com").closest("tr")!;
    expect(rowOk).toHaveTextContent("已登录");
    expect(rowOk).toHaveTextContent("#11");
    expect(rowOk).toHaveTextContent("plus");
    expect(rowOk).toHaveTextContent("生产组 #3 · #42");
    expect(rowOk).toHaveTextContent("状态 启用");
    expect(rowOk).toHaveTextContent("容量 0/3");
    expect(rowOk).toHaveTextContent("调度 开启");
    expect(rowOk).toHaveTextContent("P0");
    expect(within(rowOk).getByTitle("5h 已用 0%")).toHaveTextContent("0%");
    expect(within(rowOk).getByTitle(/7d 已用 82.5%.*重置时间/)).toHaveTextContent("82.5%");
    // Local result remains completely untouched
    expect(rowOk).toHaveTextContent("本地旧失败记录");
    expect(rowOk).toHaveTextContent("失败");

    const rowErr = within(table).getByText("err@example.com").closest("tr")!;
    expect(rowErr).toHaveTextContent("中转异常");
    expect(rowErr).toHaveTextContent("invalid_grant: token revoked");
    expect(rowErr).toHaveTextContent("本地上次成功");
    expect(rowErr).toHaveTextContent("中转 #20");

    const rowPaused = within(table).getByText("paused@example.com").closest("tr")!;
    expect(rowPaused).toHaveTextContent("已暂停调度");
    expect(rowPaused).toHaveTextContent("调度 关闭");
    expect(rowPaused).toHaveTextContent("暂无数据");

    const rowLimited = within(table).getByText("limited@example.com").closest("tr")!;
    expect(rowLimited).toHaveTextContent("限流中");

    const rowMissing = within(table).getByText("missing@example.com").closest("tr")!;
    expect(rowMissing).toHaveTextContent("未入库");

    const rowConflict = within(table).getByText("conflict@example.com").closest("tr")!;
    expect(rowConflict).toHaveTextContent("多账号冲突");

    // Top 5 local KPIs are strictly unchanged
    expect(screen.getByTestId("stat-total")).toHaveTextContent("6");
    expect(screen.getByTestId("stat-success")).toHaveTextContent("2");
    expect(screen.getByTestId("stat-failed")).toHaveTextContent("1");
    expect(screen.getByTestId("stat-banned")).toHaveTextContent("0");
  });

  it("2. filters by remote status and search regardless of local execution results", async () => {
    const user = userEvent.setup();
    const accounts = [
      makeAccount({ id: "a1", email: "one@example.com", last_status: "success" }),
      makeAccount({ id: "a2", email: "two@example.com", last_status: "error" }),
      makeAccount({ id: "a3", email: "three@example.com", last_status: "success" }),
    ];

    const { api } = createMockApi({ accounts });
    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce({
      base_url: "https://sub2api.example.com",
      synced_at: "2026-12-10 20:31:00",
      accounts: [
        { id: 301, name: "Alpha Remote", email: "one@example.com", status: "active", groups: [{ id: 5, name: "开发组" }] },
        { id: 302, name: "Beta Remote", email: "two@example.com", status: "active" },
        {
          id: 303,
          name: "Gamma Broken",
          email: "three@example.com",
          status: "error",
          error_message: "revoked",
        },
      ],
    });

    render(<App api={api} />);
    await screen.findByText("one@example.com");

    const remoteTabs = await screen.findByRole("tablist", { name: "中转站状态筛选" });
    expect(screen.queryByRole("tablist", { name: "账号状态筛选" })).not.toBeInTheDocument();

    // Filter remote = healthy -> one & two visible, three hidden
    await user.click(within(remoteTabs).getByRole("tab", { name: /已登录/ }));
    expect(screen.getByText("one@example.com")).toBeInTheDocument();
    expect(screen.getByText("two@example.com")).toBeInTheDocument();
    expect(screen.queryByText("three@example.com")).not.toBeInTheDocument();

    const searchInput = screen.getByLabelText("筛选账号");
    await user.type(searchInput, "#303");
    expect(screen.getByText("没有匹配的账号")).toBeInTheDocument();
    await user.click(within(remoteTabs).getByRole("tab", { name: /全部/ }));
    expect(screen.queryByText("one@example.com")).not.toBeInTheDocument();
    expect(screen.queryByText("two@example.com")).not.toBeInTheDocument();
    expect(screen.getByText("three@example.com")).toBeInTheDocument();
    await user.clear(searchInput);
    await user.type(searchInput, "开发组");
    expect(screen.getByText("one@example.com")).toBeInTheDocument();
    expect(screen.queryByText("three@example.com")).not.toBeInTheDocument();
  });

  it("3. selects only eligible missing + error accounts via 勾选未入库/异常, skipping banned, reconcile_required, and pending_save", async () => {
    const user = userEvent.setup();
    const accounts = [
      makeAccount({ id: "eligible-missing", email: "missing@example.com" }),
      makeAccount({ id: "eligible-error", email: "err@example.com", last_status: "error" }),
      makeAccount({ id: "skip-healthy", email: "healthy@example.com" }),
      makeAccount({ id: "skip-banned", email: "banned@example.com", last_status: "banned" }),
      makeAccount({
        id: "skip-reconcile",
        email: "reconcile@example.com",
        run_result: {
          status: "reconcile_required",
          message: "待核对",
          stage: "write",
          account_id: null,
          operation_id: "op-r",
          base_url: "https://sub2api.example.com",
          email: "reconcile@example.com",
          run_id: "run-r",
          scheduling: "not_requested",
        },
      }),
      makeAccount({ id: "skip-pending-save", email: "pending@example.com" }),
    ];

    const jobWithPending = makeJob({
      pending_saves: {
        "skip-pending-save": {
          error: "磁盘写入失败",
          result: {
            status: "success",
            message: "已写入待补存",
            stage: "written",
            account_id: 77,
            operation_id: "op-p",
            base_url: "https://sub2api.example.com",
            email: "pending@example.com",
            run_id: "run-p",
            scheduling: "enabled",
          },
        },
      },
    });

    const { api } = createMockApi({ accounts, job: jobWithPending });
    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce({
      base_url: "https://sub2api.example.com",
      synced_at: "2026-12-10 20:32:00",
      accounts: [
        { id: 401, email: "err@example.com", status: "error", error_message: "token expired" },
        { id: 402, email: "healthy@example.com", status: "active" },
        // missing, banned, reconcile, pending_save are all absent from remote -> missing (needsLogin: true),
        // but banned / reconcile_required / pending_save MUST be excluded from selectableNeedsLoginIds
      ],
    });

    render(<App api={api} />);
    await screen.findByText("missing@example.com");

    const selectBtn = await screen.findByTestId("btn-select-needs-login");
    expect(selectBtn).toHaveTextContent("勾选未入库/异常 (2)");

    await user.click(selectBtn);

    expect(screen.getByLabelText("选择 missing@example.com")).toBeChecked();
    expect(screen.getByLabelText("选择 err@example.com")).toBeChecked();
    expect(screen.getByLabelText("选择 healthy@example.com")).not.toBeChecked();
    expect(screen.getByLabelText("选择 banned@example.com")).not.toBeChecked();
    expect(screen.getByLabelText("选择 reconcile@example.com")).not.toBeChecked();
    expect(screen.getByLabelText("选择 pending@example.com")).not.toBeChecked();

    const batchBtn = screen.getByTestId("btn-batch-run");
    expect(batchBtn).toHaveTextContent("批量登入选中 (2)");
    await user.click(batchBtn);
    expect(api.startJob).toHaveBeenCalledWith({
      entry_ids: ["eligible-missing", "eligible-error"],
    });
  });

  it("4. opens RemoteOnlyAccountsDialog with search, category filter, copy actions, and XSS-safe rendering", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi({
      accounts: [makeAccount({ id: "local-1", email: "local@example.com" })],
    });

    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce({
      base_url: "https://sub2api.example.com",
      synced_at: "2026-12-10 20:33:00",
      accounts: [
        { id: 1, name: "Local Match", email: "local@example.com", status: "active" },
        {
          id: 501,
          name: '<img src=x onerror="window.__xss=1">UnsafeName',
          extra: { email: "<script>alert(1)</script>@example.com" },
          status: "error",
          error_message: "<script>evil()</script> auth failed",
          credentials: { plan_type: "team" },
        },
        {
          id: 502,
          name: "Healthy Remote Only",
          email: "only-ok@example.com",
          status: "active",
          groups: [{ id: 9, name: "测试组" }],
          current_concurrency: 2,
          concurrency: 4,
          extra: { codex_5h_used_percent: 45 },
          schedulable: true,
        },
      ],
    });

    render(<App api={api} />);
    await screen.findByText("local@example.com");

    const viewRemoteOnlyBtn = await screen.findByTestId("btn-view-remote-only");
    expect(viewRemoteOnlyBtn).toHaveTextContent("仅中转站 (2)");
    await user.click(viewRemoteOnlyBtn);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("仅在中转站存在的 OpenAI OAuth 账号 (2)");
    expect(dialog).toHaveTextContent("https://sub2api.example.com");

    // Verify XSS payloads are rendered safely as plain text with zero injected tags
    const list = within(dialog).getByRole("list", { name: "仅中转站账号列表" });
    expect(list).toHaveTextContent('<img src=x onerror="window.__xss=1">UnsafeName');
    expect(list).toHaveTextContent("<script>alert(1)</script>@example.com");
    expect(list).toHaveTextContent("<script>evil()</script> auth failed");
    expect(list.querySelector("script")).toBeNull();
    expect(list.querySelector("img")).toBeNull();

    // Category filter: healthy only
    const dialogTabs = within(dialog).getByRole("tablist", { name: "仅中转站账号状态筛选" });
    await user.click(within(dialogTabs).getByRole("tab", { name: /已登录/ }));
    expect(list).toHaveTextContent("only-ok@example.com");
    expect(list).toHaveTextContent("测试组 #9");
    expect(list).toHaveTextContent("容量 2/4");
    expect(list).toHaveTextContent("45%");
    expect(list).toHaveTextContent("调度 开启");
    expect(list).not.toHaveTextContent("<script>alert(1)</script>@example.com");

    // Back to all and search by error message
    await user.click(within(dialogTabs).getByRole("tab", { name: /全部/ }));
    const searchInput = within(dialog).getByLabelText("筛选仅中转站账号");
    await user.type(searchInput, "auth failed");
    expect(list).toHaveTextContent("#501");
    expect(list).not.toHaveTextContent("only-ok@example.com");

    // Copy buttons
    await user.click(within(dialog).getByRole("button", { name: "复制账号 ID #501" }));
    expect(api.writeClipboardText).toHaveBeenCalledWith("501");

    await user.click(
      within(dialog).getByRole("button", {
        name: "复制邮箱 <script>alert(1)</script>@example.com",
      }),
    );
    expect(api.writeClipboardText).toHaveBeenCalledWith("<script>alert(1)</script>@example.com");

    // Close via Escape
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("5. syncs from Settings Test Connection only when matching saved config, adopts tested accounts on save, clears on unsaved/new relay save and backup import with connection_changed", async () => {
    const user = userEvent.setup();
    const initialCfg = makeConfig({
      base_url: "https://relay-a.example.com",
      api_key: "sk-relay-a",
    });
    const localAcct = makeAccount({ id: "u1", email: "user@example.com" });

    const { api } = createMockApi({
      config: initialCfg,
      accounts: [localAcct],
    });

    // (a) Test connection with SAME config as saved -> updates workbench sync
    api.testSub2APIConnection.mockResolvedValueOnce({
      ok: true,
      resources: {
        groups: { ok: true, items: [], count: 0, complete: true },
        proxies: { ok: true, items: [], count: 0, complete: true },
        openai_accounts: {
          ok: true,
          items: [{ id: 601, name: "Relay A User", email: "user@example.com", status: "active" }],
          count: 1,
          complete: true,
        },
      },
      groups: [],
      proxies: [],
      openai_accounts: [{ id: 601, name: "Relay A User", email: "user@example.com", status: "active" }],
    });

    render(<App api={api} />);
    await user.click(await screen.findByRole("button", { name: "暂停自动同步" }));
    await user.click(screen.getByRole("button", { name: /连接与策略/ }));
    await user.click(await screen.findByRole("button", { name: /测试连接并加载分组/ }));
    await waitFor(() => {
      expect(screen.getByTestId("conn-status-pill")).toHaveTextContent("已连接");
    });

    // Navigate to Workbench -> synced automatically from Test Connection
    await user.click(screen.getByRole("button", { name: /工作台/ }));
    const barAfterMatchTest = await screen.findByTestId("remote-sync-bar");
    expect(barAfterMatchTest).toHaveTextContent("https://relay-a.example.com");
    expect(screen.getByRole("table")).toHaveTextContent("#601");

    // (b) Go back to Settings, edit to Relay B (unsaved), test connection -> MUST NOT pollute Workbench
    await user.click(screen.getByRole("button", { name: /连接与策略/ }));
    const urlInput = await screen.findByLabelText("Sub2API 地址");
    await user.clear(urlInput);
    await user.type(urlInput, "https://relay-b.example.com");

    api.testSub2APIConnection.mockResolvedValueOnce({
      ok: true,
      resources: {
        groups: { ok: true, items: [], count: 0, complete: true },
        proxies: { ok: true, items: [], count: 0, complete: true },
        openai_accounts: {
          ok: true,
          items: [
            {
              id: 702,
              name: "Relay B Broken",
              email: "user@example.com",
              status: "error",
              error_message: "relay-b error",
            },
          ],
          count: 1,
          complete: true,
        },
      },
      groups: [],
      proxies: [],
      openai_accounts: [
        {
          id: 702,
          name: "Relay B Broken",
          email: "user@example.com",
          status: "error",
          error_message: "relay-b error",
        },
      ],
    });

    await user.click(screen.getByRole("button", { name: /测试连接并加载分组/ }));
    await waitFor(() => {
      expect(api.testSub2APIConnection).toHaveBeenCalledTimes(2);
    });

    // Switch to Workbench without saving -> still shows Relay A (#601), NOT Relay B (#702)
    await user.click(screen.getByRole("button", { name: /工作台/ }));
    expect(await screen.findByTestId("remote-sync-bar")).toHaveTextContent(
      "https://relay-a.example.com",
    );
    expect(screen.getByRole("table")).toHaveTextContent("#601");
    expect(screen.getByRole("table")).not.toHaveTextContent("#702");

    // (c) Go back to Settings and Save Relay B -> adopts the just-tested Relay B openai_accounts (#702)
    await user.click(screen.getByRole("button", { name: /连接与策略/ }));
    await user.click(await screen.findByRole("button", { name: "保存配置" }));
    await waitFor(() => {
      expect(api.updateConfig).toHaveBeenCalledWith(
        expect.objectContaining({ base_url: "https://relay-b.example.com" }),
      );
    });

    await user.click(screen.getByRole("button", { name: /工作台/ }));
    expect(await screen.findByTestId("remote-sync-bar")).toHaveTextContent(
      "https://relay-b.example.com",
    );
    expect(screen.getByRole("table")).toHaveTextContent("#702");
    expect(screen.getByRole("table")).toHaveTextContent("relay-b error");

    // (d) Save a brand new untested Relay C -> clears old sync cache cleanly
    await user.click(screen.getByRole("button", { name: /连接与策略/ }));
    const urlInput2 = await screen.findByLabelText("Sub2API 地址");
    await user.clear(urlInput2);
    await user.type(urlInput2, "https://relay-c.example.com");
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => {
      expect(api.updateConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({ base_url: "https://relay-c.example.com" }),
      );
    });

    await user.click(screen.getByRole("button", { name: /工作台/ }));
    await screen.findByText("user@example.com");
    expect(screen.queryByTestId("remote-sync-bar")).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "中转站状态" })).not.toBeInTheDocument();

    // (e) Sync Relay C, then import a backup with connection_changed: true -> clears cache
    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce({
      base_url: "https://relay-c.example.com",
      synced_at: "2026-12-10 20:35:00",
      accounts: [{ id: 803, email: "user@example.com", status: "active" }],
    });
    await user.click(screen.getByTestId("btn-sync-remote"));
    expect(await screen.findByTestId("remote-sync-bar")).toHaveTextContent(
      "https://relay-c.example.com",
    );

    await user.click(screen.getByRole("button", { name: /配置与备份/ }));
    const fileInput = (await screen.findByLabelText("备份或配置文件")) as HTMLInputElement;
    const cfgBackup = makeJsonFile(
      {
        version: 1,
        scope: "config",
        config: { base_url: "https://relay-d.example.com", api_key: "sk-relay-d" },
      },
      "relay-d.json",
    );
    fireEvent.change(fileInput, { target: { files: [cfgBackup] } });
    await waitFor(() => {
      expect(screen.getByTestId("backup-file-badge")).toHaveTextContent("纯配置");
    });

    const importReport = {
      preview: true,
      added: 0,
      overwritten: 0,
      skipped: 0,
      duplicates: [],
      blocked: [],
      scope: "config" as const,
      has_config: true as const,
      has_accounts: false,
      incoming_account_count: 0,
      will_restore_config: true,
      will_import_accounts: false,
      config_summary: {
        will_restore: true,
        changed: true,
        connection_changed: true,
        incoming_base_url: "https://relay-d.example.com",
        incoming_has_api_key: true,
        secrets_redacted: false,
        api_key_action: "updated" as const,
        changes: [],
      },
    };
    api.importStorage
      .mockResolvedValueOnce(importReport)
      .mockResolvedValueOnce({ ...importReport, preview: false });
    api.getState.mockResolvedValueOnce(
      makeState({
        config: makeConfig({
          base_url: "https://relay-d.example.com",
          api_key: "sk-relay-d",
        }),
        accounts: [localAcct],
      }),
    );

    await user.click(screen.getByTestId("backup-preview-btn"));
    await user.click(await screen.findByTestId("backup-confirm-btn"));
    await waitFor(() => {
      expect(api.importStorage).toHaveBeenCalledTimes(2);
    });

    await user.click(screen.getByRole("button", { name: /工作台/ }));
    await screen.findByText("user@example.com");
    expect(screen.queryByTestId("remote-sync-bar")).not.toBeInTheDocument();
  });

  it("6. marks remote sync stale until the next scheduled refresh when a login batch completes", async () => {
    const acct = makeAccount({ id: "b1", email: "batch@example.com" });
    const { api, emitJobSnapshot } = createMockApi({ accounts: [acct] });

    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce({
      base_url: "https://sub2api.example.com",
      synced_at: "2026-12-10 20:36:00",
      accounts: [],
    });

    render(<App api={api} />);
    await screen.findByRole("columnheader", { name: "中转站状态" });
    expect(screen.queryByTestId("remote-sync-stale")).not.toBeInTheDocument();
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(1);

    // Job transitions from running -> done
    act(() => {
      emitJobSnapshot({
        job: makeJob({ running: true, run_id: "run-1", step: "logging_in", current_entry_id: "b1" }),
        accounts: [acct],
      });
    });
    act(() => {
      emitJobSnapshot({
        job: makeJob({ running: false, run_id: "run-1", step: "done", completed_count: 1 }),
        accounts: [makeAccount({ ...acct, last_status: "success", last_sub2api_account_id: 901 })],
      });
    });

    expect(await screen.findByTestId("remote-sync-stale")).toHaveTextContent(
      "队列已变更，等待同步",
    );
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(1);
  });

  it("7. shows actionable error + jump to Settings when saved config is missing, and preserves previous ready cache on refresh failure with retry", async () => {
    const user = userEvent.setup();

    // Case A: missing saved config -> no IPC call, shows error + 前往配置 button
    const missingBundle = createMockApi({
      config: makeConfig({ base_url: "", api_key: "", has_api_key: false }),
      accounts: [makeAccount({ id: "m1", email: "m1@example.com" })],
    });
    const firstRender = render(<App api={missingBundle.api} />);
    await screen.findByText("m1@example.com");

    await user.click(screen.getByTestId("btn-sync-remote"));
    expect(missingBundle.api.syncRemoteOpenAIAccounts).not.toHaveBeenCalled();

    const missingErr = await screen.findByTestId("remote-sync-error");
    expect(missingErr).toHaveTextContent("连接与策略");
    await user.click(within(missingErr).getByRole("button", { name: "前往配置" }));
    expect(await screen.findByRole("heading", { name: "连接与策略" })).toBeInTheDocument();
    firstRender.unmount();

    // Case B: IPC failure on initial sync -> retry succeeds -> refresh failure preserves ready cache -> retry succeeds
    const readyBundle = createMockApi({
      accounts: [makeAccount({ id: "r1", email: "retry@example.com" })],
    });
    readyBundle.api.syncRemoteOpenAIAccounts
      .mockRejectedValueOnce(new Error("上游网关 502"))
      .mockResolvedValueOnce({
        base_url: "https://sub2api.example.com",
        synced_at: "2026-12-10 20:40:00",
        accounts: [{ id: 910, name: "Cached OK", email: "retry@example.com", status: "active" }],
      })
      .mockRejectedValueOnce(new Error("刷新超时"))
      .mockResolvedValueOnce({
        base_url: "https://sub2api.example.com",
        synced_at: "2026-12-10 20:41:00",
        accounts: [
          {
            id: 910,
            name: "Cached OK",
            email: "retry@example.com",
            status: "error",
            error_message: "refreshed err",
          },
        ],
      });

    render(<App api={readyBundle.api} />);
    await screen.findByText("retry@example.com");

    // Initial sync fails
    const initErr = await screen.findByTestId("remote-sync-error");
    expect(initErr).toHaveTextContent("上游网关 502");
    expect(screen.queryByRole("columnheader", { name: "中转站状态" })).not.toBeInTheDocument();

    // Retry succeeds -> ready cache populated
    await user.click(within(initErr).getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(screen.getByRole("table")).toHaveTextContent("#910");
    });
    expect(screen.queryByTestId("remote-sync-error")).not.toBeInTheDocument();
    expect(screen.getByRole("table")).toHaveTextContent("已登录");

    // Refresh fails -> error shown AND previous ready cache (#910 已登录) preserved
    await user.click(screen.getByTestId("btn-sync-remote"));
    const refreshErr = await screen.findByTestId("remote-sync-error");
    expect(refreshErr).toHaveTextContent("刷新超时");
    expect(screen.getByRole("table")).toHaveTextContent("#910");
    expect(screen.getByRole("table")).toHaveTextContent("已登录");

    // Retry after refresh failure -> updates to fresh status and clears error
    await user.click(within(refreshErr).getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(screen.getByRole("table")).toHaveTextContent("refreshed err");
    });
    expect(screen.queryByTestId("remote-sync-error")).not.toBeInTheDocument();
    expect(readyBundle.api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(4);
  });

  it("8. marks stale on reconcile/retry-scheduling/resolve/remote banned deletion and discards stale in-flight sync after relay change", async () => {
    const user = userEvent.setup();
    const schedAcct = makeAccount({
      id: "s1",
      email: "sched@example.com",
      run_result: {
        status: "success",
        message: "待开启调度",
        stage: "written",
        account_id: 99,
        operation_id: "op-s",
        base_url: "https://sub2api.example.com",
        email: "sched@example.com",
        run_id: "run-s",
        scheduling: "pending",
      },
    });
    const bannedAcct = makeAccount({
      id: "b1",
      email: "banned@example.com",
      last_status: "banned",
      target_account_id: 77,
    });

    const { api } = createMockApi({ accounts: [schedAcct, bannedAcct] });
    api.syncRemoteOpenAIAccounts
      .mockResolvedValueOnce({
        base_url: "https://sub2api.example.com",
        synced_at: "2026-12-10 20:42:00",
        accounts: [
          { id: 99, email: "sched@example.com", status: "active", schedulable: false },
          { id: 77, email: "banned@example.com", status: "error", error_message: "banned" },
        ],
      })
      .mockResolvedValueOnce({
        base_url: "https://sub2api.example.com",
        synced_at: "2026-12-10 20:43:00",
        accounts: [
          { id: 99, email: "sched@example.com", status: "active", schedulable: true },
          { id: 77, email: "banned@example.com", status: "error", error_message: "banned" },
        ],
      });

    render(<App api={api} />);
    await screen.findByText("sched@example.com");

    // Sync -> retry-scheduling marks stale
    await screen.findByRole("columnheader", { name: "中转站状态" });
    expect(screen.queryByTestId("remote-sync-stale")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "重试开启调度" }));
    expect(await screen.findByTestId("remote-sync-stale")).toBeInTheDocument();

    // Re-sync clears stale -> remote banned deletion marks stale again
    await user.click(screen.getByTestId("btn-sync-remote"));
    await waitFor(() => {
      expect(screen.queryByTestId("remote-sync-stale")).not.toBeInTheDocument();
    });

    api.deleteBannedAccounts.mockResolvedValueOnce({
      ok: true,
      delete_remote: true,
      requested_count: 1,
      deleted_local_count: 1,
      deleted_remote_count: 1,
      remote_not_found_count: 0,
      failed_count: 0,
      skipped_ids: [],
      deleted_ids: ["b1"],
      deleted_remote_ids: [77],
      storage_error: "",
      items: [],
      job: makeJob(),
      accounts: [schedAcct],
    });
    await user.click(screen.getByTestId("btn-delete-banned"));
    const deleteDialog = await screen.findByRole("dialog");
    await user.click(within(deleteDialog).getByRole("button", { name: /确认删除/ }));
    expect(await screen.findByTestId("remote-sync-stale")).toBeInTheDocument();

    // Race guard: start a slow sync, switch relay & save before it resolves -> late response is discarded
    const slowSync = Promise.withResolvers<SyncOpenAIAccountsResponse>();
    api.syncRemoteOpenAIAccounts.mockReturnValueOnce(slowSync.promise);

    await user.click(screen.getByTestId("btn-sync-remote"));
    await user.click(screen.getByRole("button", { name: /连接与策略/ }));
    const urlInput = await screen.findByLabelText("Sub2API 地址");
    await user.clear(urlInput);
    await user.type(urlInput, "https://relay-new.example.com");
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => {
      expect(api.updateConfig).toHaveBeenCalledWith(
        expect.objectContaining({ base_url: "https://relay-new.example.com" }),
      );
    });

    // Now resolve the stale sync from old relay
    await act(async () => {
      slowSync.resolve({
        base_url: "https://sub2api.example.com",
        synced_at: "2026-12-10 20:44:00",
        accounts: [{ id: 999, email: "sched@example.com", status: "active" }],
      });
      await Promise.resolve();
    });

    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce({
      base_url: "https://relay-new.example.com",
      synced_at: "2026-12-10 20:45:00",
      accounts: [{ id: 1001, email: "sched@example.com", status: "active" }],
    });
    await user.click(screen.getByRole("button", { name: /工作台/ }));
    expect(await screen.findByTestId("remote-sync-bar")).toHaveTextContent("https://relay-new.example.com");
    expect(screen.getByRole("table")).toHaveTextContent("#1001");
    expect(screen.queryByText("#999")).not.toBeInTheDocument();
  });

  it("refreshes every five seconds without overlap or toasts, retaining the last snapshot on failure", async () => {
    vi.useFakeTimers();
    const { api } = createMockApi({ accounts: [makeAccount()] });
    const snapshot: SyncOpenAIAccountsResponse = {
      base_url: "https://sub2api.example.com",
      synced_at: "2026-12-10 20:00:00",
      accounts: [{ id: 12, email: "user@example.com", current_concurrency: 1, concurrency: 4, status: "active" }],
    };
    const pending = Promise.withResolvers<SyncOpenAIAccountsResponse>();
    api.syncRemoteOpenAIAccounts
      .mockResolvedValueOnce(snapshot)
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error("暂时离线"))
      .mockResolvedValue(snapshot);
    const view = render(<App api={api} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const table = screen.getByRole("table");
    expect(table).toHaveTextContent("容量 1/4");
    const checkbox = screen.getByLabelText("选择 user@example.com");
    fireEvent.click(checkbox);

    await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("btn-sync-remote")).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(2);
    expect(table).toHaveTextContent("容量 1/4");
    await act(async () => {
      pending.resolve({
        ...snapshot,
        synced_at: "2026-12-10 20:00:11",
        accounts: [{ ...snapshot.accounts[0], current_concurrency: 3, schedulable: false }],
      });
    });
    expect(table).toHaveTextContent("容量 3/4");
    expect(table).toHaveTextContent("调度 关闭");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.getByTestId("remote-sync-error")).toHaveTextContent("暂时离线");
    expect(screen.getByTestId("remote-sync-bar")).toHaveTextContent("20:00:11");
    expect(table).toHaveTextContent("容量 3/4");
    expect(screen.getByTestId("toast-stack")).toBeEmptyDOMElement();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.queryByTestId("remote-sync-error")).not.toBeInTheDocument();
    expect(table).toHaveTextContent("容量 1/4");
    expect(checkbox).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "暂停自动同步" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(4);
    await act(async () => { fireEvent.click(screen.getByTestId("btn-sync-remote")); });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(5);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "恢复自动同步" })); });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(6);
    fireEvent.click(screen.getByRole("button", { name: /连接与策略/ }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(6);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /工作台/ })); });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(7);
    view.unmount();
    await vi.advanceTimersByTimeAsync(5000);
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(7);
  });
});
