/// <reference lib="es2024.promise" />
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncOpenAIAccountsResponse, TestConnectionResponse } from "@shared/types";
import type { LocalAccountRemoteMatch, RemoteAccountHealth, RemoteAccountView } from "@shared/remoteSync";
import { App } from "@renderer/App";
import { createMockApi, makeAccount, makeConfig, makeJob, makeSyncSnapshot } from "./helpers/mockApi";

function health(fields: Partial<RemoteAccountHealth> = {}): RemoteAccountHealth {
  return {
    category: "healthy", label: "已登录", tone: "success", detail: "", groupLabel: "未分组",
    usageWindows: [], usageUpdatedAt: "", sessionWindow: "", displayEmail: "", planType: "",
    tokenExpiresAt: "", lastUsedAt: "", tokenExpiredHint: false, ...fields,
  };
}

function linked(
  entryId: string, account: RemoteAccountView, fields: Partial<RemoteAccountHealth> = {},
): LocalAccountRemoteMatch {
  const remoteHealth = health(fields);
  const { category, label, tone, detail } = remoteHealth;
  return {
    entryId, matchKind: "email", category, label, tone, detail, remoteHealth,
    remoteAccount: account, remoteAccountId: account.id, conflictAccounts: [], needsLogin: category === "error",
  };
}

function missing(entryId: string): LocalAccountRemoteMatch {
  return {
    entryId, category: "missing", matchKind: "not_found", label: "未入库", tone: "neutral", detail: "",
    remoteAccount: null, remoteAccountId: null, remoteHealth: null, conflictAccounts: [], needsLogin: true,
  };
}

const broken = { category: "error", tone: "danger", label: "中转异常" } as const;

describe("Remote OpenAI OAuth status sync integration", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows remote statuses and metrics without changing local results or KPIs", async () => {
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
    const catalog = [
      { id: 11, name: "Relay OK", current_concurrency: 0, concurrency: 3, priority: 0, status: "active", schedulable: true },
      { id: 12, name: "Relay Err", status: "error" },
      { id: 13, name: "Relay Paused", status: "active", schedulable: false },
      { id: 14, name: "Relay Limited", status: "active" },
      { id: 15, name: "Dup One" }, { id: 16, name: "Dup Two" },
    ];
    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce(makeSyncSnapshot({
      synced_at: "2026-12-10 20:30:00", accounts: catalog,
      matches: [
        linked("a-ok", catalog[0], {
          groupLabel: "生产组 #3 · #42", planType: "plus",
          usageWindows: [{ label: "5h", percent: 0, resetAt: "" }, { label: "7d", percent: 82.5, resetAt: "2026-12-11 12:00" }],
        }),
        linked("a-err", catalog[1], { ...broken, detail: "invalid_grant: token revoked" }),
        linked("a-paused", catalog[2], { category: "paused", label: "已暂停调度", tone: "warning" }),
        linked("a-limited", catalog[3], { category: "limited", label: "限流中", tone: "warning" }),
        missing("a-missing"),
        {
          ...missing("a-conflict"), category: "conflict", matchKind: "ambiguous", label: "多账号冲突",
          tone: "warning", conflictAccounts: catalog.slice(4), needsLogin: false,
        },
      ],
    }));

    render(<App api={api} />);

    await screen.findByRole("columnheader", { name: "中转站状态" });
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledTimes(1);

    const syncBar = await screen.findByTestId("remote-sync-bar");
    expect(syncBar).toHaveTextContent("中转站已同步");
    expect(syncBar).toHaveTextContent("https://sub2api.example.com");
    expect(syncBar).toHaveTextContent("2026-12-10 20:30:00");
    expect(syncBar).toHaveTextContent("中转站共 6 个");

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

  it("combines remote status filters with account ID and group searches", async () => {
    const user = userEvent.setup();
    const accounts = [
      makeAccount({ id: "a1", email: "one@example.com", last_status: "success" }),
      makeAccount({ id: "a2", email: "two@example.com", last_status: "error" }),
      makeAccount({ id: "a3", email: "three@example.com", last_status: "success" }),
    ];

    const { api } = createMockApi({ accounts });
    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce(makeSyncSnapshot({
      matches: [
        linked("a1", { id: 301, name: "Alpha Remote" }, { groupLabel: "开发组 #5" }),
        linked("a2", { id: 302, name: "Beta Remote" }),
        linked("a3", { id: 303, name: "Gamma Broken" }, { ...broken, detail: "revoked" }),
      ],
    }));

    render(<App api={api} />);
    await screen.findByText("one@example.com");

    const remoteTabs = await screen.findByRole("tablist", { name: "中转站状态筛选" });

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

  it("excludes banned, pending and unresolved accounts from the suggested login batch", async () => {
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
    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce(makeSyncSnapshot({
      matches: [
        missing("eligible-missing"), linked("eligible-error", { id: 401 }, broken),
        linked("skip-healthy", { id: 402 }), missing("skip-banned"), missing("skip-reconcile"), missing("skip-pending-save"),
      ],
    }));

    render(<App api={api} />);
    await screen.findByText("missing@example.com");

    const selectBtn = await screen.findByTestId("btn-select-needs-login");
    expect(selectBtn).toHaveTextContent("勾选未入库/异常 (2)");

    await user.click(selectBtn);

    const batchBtn = screen.getByTestId("btn-batch-run");
    expect(batchBtn).toHaveTextContent("批量登入选中 (2)");
    await user.click(batchBtn);
    expect(api.startJob).toHaveBeenCalledWith({
      entry_ids: ["eligible-missing", "eligible-error"],
    });
  });

  it("distinguishes marked conflict candidates from confirmed and remote-only labels in workbench searches", async () => {
    const user = userEvent.setup();
    const local = [
      makeAccount({ id: "one", email: "one@example.com" }),
      makeAccount({ id: "two", email: "two@example.com" }),
      makeAccount({ id: "ambiguous", email: "ambiguous@example.com" }),
      makeAccount({ id: "mismatch", email: "mismatch@example.com", target_account_id: 18 }),
    ];
    const { api } = createMockApi({ accounts: local });
    const accounts = [11, 12, 13, 14, 15, 16, 17, 18].map((id) => ({ id, name: `Remote ${id}` }));
    const target = accounts[7];
    api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({
      accounts,
      matches: [
        linked("one", accounts[0]), linked("two", accounts[1]),
        {
          ...missing("ambiguous"), category: "conflict", matchKind: "ambiguous", label: "多账号冲突",
          tone: "warning", conflictAccounts: accounts.slice(4, 7), needsLogin: false,
        },
        {
          ...missing("mismatch"), category: "conflict", matchKind: "email_mismatch", label: "邮箱不符",
          tone: "warning", remoteAccount: target, remoteAccountId: target.id, conflictAccounts: [target], needsLogin: false,
        },
      ],
      remoteOnly: accounts.slice(2, 4).map((account) => ({ account, health: health() })),
    }));
    api.listCheckModels.mockResolvedValue(["gpt-5.4"]);
    api.runIntelligenceCheck.mockResolvedValue({ text: "模型回复", model: "gpt-5.4", reasoning_effort: "high", incomplete: false });
    const { unmount } = render(<App api={api} initialView="check" />);
    try {
      await screen.findByRole("option", { name: /Remote 11/ });
      await user.click(screen.getByRole("button", { name: "批量选择" }));
      await user.click(screen.getByRole("checkbox", { name: /全选筛选结果/ }));
      await user.click(screen.getByRole("button", { name: "确认选择" }));
      await user.click(screen.getByRole("button", { name: /开始批量检测/ }));
      for (const id of [11, 13, 15, 17, 18]) {
        await user.click(await screen.findByRole("button", { name: `标记账号 #${id} 为降智` }));
      }
      await user.click(screen.getByRole("button", { name: /工作台/ }));
      const search = await screen.findByLabelText("筛选账号");
      await user.type(search, "降智");
      const table = screen.getByRole("table");
      expect(within(table).getByText("降智").closest("tr")).toHaveTextContent("one@example.com");
      expect(table).not.toHaveTextContent("two@example.com");
      const ambiguous = within(table).getByText("ambiguous@example.com").closest("tr")!;
      expect(ambiguous).toHaveTextContent("候选 #15 已标降智");
      expect(ambiguous).toHaveTextContent("候选 #17 已标降智");
      expect(ambiguous).not.toHaveTextContent("候选 #16");
      const mismatch = within(table).getByText("mismatch@example.com").closest("tr")!;
      expect(mismatch).toHaveTextContent("邮箱不符");
      expect(mismatch).toHaveTextContent("候选 #18 已标降智");

      await user.type(search, " #17");
      expect(table).toHaveTextContent("ambiguous@example.com");
      expect(table).not.toHaveTextContent("mismatch@example.com");
      fireEvent.change(search, { target: { value: "降智 #16" } });
      expect(table).toHaveTextContent("没有匹配的账号");
      fireEvent.change(search, { target: { value: "#16" } });
      expect(table).toHaveTextContent("ambiguous@example.com");
      fireEvent.change(search, { target: { value: "降智 #18" } });
      expect(table).toHaveTextContent("mismatch@example.com");
      expect(table).not.toHaveTextContent("ambiguous@example.com");
      await user.click(screen.getByTestId("btn-view-remote-only"));
      await user.type(screen.getByLabelText("筛选仅中转站账号"), "降智");
      const list = screen.getByRole("list", { name: "仅中转站账号列表" });
      expect(list).toHaveTextContent("降智");
      expect(list).toHaveTextContent("Remote 13");
      expect(list).not.toHaveTextContent("Remote 14");
    } finally {
      unmount();
      window.localStorage.clear();
    }
  });

  it("filters and copies remote-only accounts without rendering untrusted HTML", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi({
      accounts: [makeAccount({ id: "local-1", email: "local@example.com" })],
    });

    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce(makeSyncSnapshot({
      matches: [linked("local-1", { id: 1, name: "Local Match" })],
      remoteOnly: [
        {
          account: { id: 501, name: '<img src=x onerror="window.__xss=1">UnsafeName' },
          health: health({
            ...broken, displayEmail: "<script>alert(1)</script>@example.com",
            detail: "<script>evil()</script> auth failed", planType: "team",
          }),
        },
        {
          account: { id: 502, name: "Healthy Remote Only", current_concurrency: 2, concurrency: 4, schedulable: true },
          health: health({
            displayEmail: "only-ok@example.com", groupLabel: "测试组 #9",
            usageWindows: [{ label: "5h", percent: 45, resetAt: "" }],
          }),
        },
      ],
    }));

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

  it("keeps the saved relay until a tested draft is saved and clears results for an untested relay", async () => {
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
    api.getCachedRemoteSync
      .mockResolvedValueOnce(makeSyncSnapshot({
        base_url: initialCfg.base_url, matches: [linked("u1", { id: 601, name: "Relay A User" })],
      }))
      .mockResolvedValueOnce(makeSyncSnapshot({
        base_url: "https://relay-b.example.com", matches: [linked("u1", { id: 702 }, { ...broken, detail: "relay-b error" })],
      }));
    const tested = (id: number): TestConnectionResponse => ({
      ok: true,
      resources: { openai_accounts: { ok: true, items: [{ id }], count: 1, complete: true } },
    });
    api.testSub2APIConnection.mockResolvedValueOnce(tested(601)).mockResolvedValueOnce(tested(702));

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
    await user.click(screen.getByRole("button", { name: /测试连接并加载分组/ }));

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
  });

  it("marks the remote snapshot stale when a login batch completes", async () => {
    const acct = makeAccount({ id: "b1", email: "batch@example.com" });
    const { api, emitJobSnapshot } = createMockApi({ accounts: [acct] });

    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce(makeSyncSnapshot({ matches: [missing("b1")] }));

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

  it("offers settings for missing credentials and retries a failed sync without losing the previous result", async () => {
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
      .mockResolvedValueOnce(makeSyncSnapshot({ matches: [linked("r1", { id: 910, name: "Cached OK" })] }))
      .mockRejectedValueOnce(new Error("刷新超时"))
      .mockResolvedValueOnce(makeSyncSnapshot({
        matches: [linked("r1", { id: 910, name: "Cached OK" }, { ...broken, detail: "refreshed err" })],
      }));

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

  it("marks scheduling and remote deletion stale and discards in-flight results after a relay change", async () => {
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
      .mockResolvedValueOnce(makeSyncSnapshot({
        matches: [linked("s1", { id: 99, schedulable: false }), linked("b1", { id: 77 }, broken)],
      }))
      .mockResolvedValueOnce(makeSyncSnapshot({
        matches: [linked("s1", { id: 99, schedulable: true }), linked("b1", { id: 77 }, broken)],
      }));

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
      slowSync.resolve(makeSyncSnapshot({ matches: [linked("s1", { id: 999 })] }));
      await Promise.resolve();
    });

    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce(makeSyncSnapshot({
      base_url: "https://relay-new.example.com", matches: [linked("s1", { id: 1001 })],
    }));
    await user.click(screen.getByRole("button", { name: /工作台/ }));
    expect(await screen.findByTestId("remote-sync-bar")).toHaveTextContent("https://relay-new.example.com");
    expect(screen.getByRole("table")).toHaveTextContent("#1001");
    expect(screen.queryByText("#999")).not.toBeInTheDocument();
  });

  it("rematches edits while paused, ignores older replies and leaves log-only snapshots alone", async () => {
    const account = makeAccount();
    const { api, emitJobSnapshot } = createMockApi({ accounts: [account] });
    api.syncRemoteOpenAIAccounts.mockResolvedValueOnce(makeSyncSnapshot({ matches: [missing(account.id)] }));
    const old = Promise.withResolvers<SyncOpenAIAccountsResponse>();
    api.getCachedRemoteSync
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(makeSyncSnapshot({ matches: [linked(account.id, { id: 68 })] }));
    render(<App api={api} />);
    const table = await screen.findByRole("table");
    await within(table).findByText("未入库");
    fireEvent.click(screen.getByRole("button", { name: "暂停自动同步" }));
    act(() => emitJobSnapshot({ job: makeJob({ logs: ["running"] }), accounts: [{ ...account }] }));
    expect(api.getCachedRemoteSync).not.toHaveBeenCalled();
    act(() => emitJobSnapshot({ job: makeJob(), accounts: [{ ...account, email: "first@example.com" }] }));
    act(() => emitJobSnapshot({ job: makeJob(), accounts: [{ ...account, email: "second@example.com" }] }));
    await within(table).findByText("#68");
    await act(async () => old.resolve(makeSyncSnapshot({ matches: [linked(account.id, { id: 42 })] })));
    expect(table).toHaveTextContent("#68");
    expect(table).not.toHaveTextContent("#42");
    expect(api.syncRemoteOpenAIAccounts).toHaveBeenCalledOnce();
  });

  it("refreshes every five seconds without overlap or toasts, retaining the last snapshot on failure", async () => {
    vi.useFakeTimers();
    const { api } = createMockApi({ accounts: [makeAccount()] });
    const account = { id: 12, email: "user@example.com", current_concurrency: 1, concurrency: 4, status: "active" };
    const snapshot = makeSyncSnapshot({ matches: [linked("acct-1", account)] });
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
      pending.resolve(makeSyncSnapshot({
        synced_at: "2026-12-10 20:00:11",
        matches: [linked("acct-1", { ...account, current_concurrency: 3, schedulable: false })],
      }));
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
