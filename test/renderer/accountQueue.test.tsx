import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "@renderer/App";
import { createMockApi, makeAccount, makeJob, makeState } from "./helpers/mockApi";

describe("AccountQueue & Workbench contracts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("distinguishes banned and failed results without hiding either account while idle", async () => {
    const user = userEvent.setup();
    const bannedAcct = makeAccount({
      id: "blocked",
      email: "banned@example.com",
      run_result: {
        status: "banned",
        message: "账号已被停用",
        stage: "login",
        account_id: null,
        operation_id: "op-1",
        base_url: "https://sub2api.example.com",
        email: "banned@example.com",
        run_id: "r1",
        scheduling: "not_requested",
      },
    });
    const failedAcct = makeAccount({
      id: "failed",
      email: "failed@example.com",
      last_status: "error",
      last_message: "超时",
    });

    const { api } = createMockApi({ accounts: [bannedAcct, failedAcct] });
    render(<App api={api} />);

    expect(await screen.findByTestId("stat-total")).toHaveTextContent("2");
    expect(screen.getByTestId("stat-banned")).toHaveTextContent("1");
    expect(screen.getByTestId("stat-failed")).toHaveTextContent("1");

    expect(screen.getByText("failed@example.com").closest("tr")).toHaveTextContent("失败");
    expect(within(screen.getByRole("region", { name: "账号概览" })).queryByRole("button")).toBeNull();

    const row = screen.getByText("banned@example.com").closest("tr")!;
    expect(row.querySelector(".pill-banned")).toHaveTextContent("已封禁");
    expect(within(row).getByRole("button", { name: "登入" })).not.toBeDisabled();
    expect(within(row).getByRole("button", { name: /编辑/ })).not.toBeDisabled();
    expect(within(row).getByRole("button", { name: /删除/ })).not.toBeDisabled();

    // Single delete invokes local deleteAccount only, never deleteBannedAccounts
    api.getState.mockResolvedValueOnce(makeState({ accounts: [failedAcct] }));
    await user.click(within(row).getByRole("button", { name: /删除/ }));
    expect(api.deleteAccount).toHaveBeenCalledWith("blocked");
    expect(api.deleteBannedAccounts).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText("banned@example.com")).not.toBeInTheDocument());
    expect(screen.getByText("failed@example.com")).toBeInTheDocument();
  });

  it("transitions active and queued rows to final result pills as batch snapshots arrive", async () => {
    const first = makeAccount({
      id: "a",
      email: "first@example.com",
      last_status: "error",
      last_message: "上次失败",
    });
    const second = makeAccount({
      id: "b",
      email: "second@example.com",
      last_status: "success",
      last_message: "旧结果",
    });

    const { api, emitJobSnapshot } = createMockApi({ accounts: [first, second] });
    render(<App api={api} />);

    await screen.findByText("first@example.com");

    const runningJob = makeJob({
      running: true,
      run_id: "run-1",
      current_entry_id: "a",
      current_email: "first@example.com",
      current_index: 1,
      total_count: 2,
      pending_entry_ids: ["b"],
      items: [
        { entry_id: "a", email: "first@example.com", status: "running", message: "", account_id: null },
        { entry_id: "b", email: "second@example.com", status: "pending", message: "", account_id: null },
      ],
      step: "launching",
    });

    act(() => {
      emitJobSnapshot({ job: runningJob, accounts: [first, second] });
    });

    const table = screen.getByRole("table");
    const rowA = within(table).getByText("first@example.com").closest("tr")!;
    const rowB = within(table).getByText("second@example.com").closest("tr")!;
    expect(rowA).toHaveClass("row-running");
    expect(rowA).toHaveTextContent("申请授权");
    expect(rowA).not.toHaveTextContent("上次失败");
    expect(rowB).toHaveClass("row-queued");
    expect(rowB).toHaveTextContent("排队中");
    expect(rowB).not.toHaveTextContent("旧结果");

    // Advance to second account, first finished
    const updatedFirst = makeAccount({
      ...first,
      last_status: "success",
      last_message: "已回写",
      last_sub2api_account_id: 42,
      last_run_at: "2026-12-08 02:30:12",
    });
    act(() => {
      emitJobSnapshot({
        job: {
          ...runningJob,
          current_entry_id: "b",
          current_email: "second@example.com",
          current_index: 2,
          pending_entry_ids: [],
          completed_count: 1,
          step: "exchanging",
          items: [
            { entry_id: "a", email: "first@example.com", status: "success", message: "已回写", account_id: 42 },
            { entry_id: "b", email: "second@example.com", status: "running", message: "", account_id: null },
          ],
        },
        accounts: [updatedFirst, second],
      });
    });

    expect(rowA).not.toHaveClass("row-running");
    expect(rowA).toHaveTextContent("中转 #42");
    expect(rowA).toHaveTextContent("已回写");
    expect(rowA).toHaveTextContent("2026-12-08 02:30:12");
    expect(rowB).toHaveClass("row-running");
    expect(rowB).toHaveTextContent("回写中转");
    expect(screen.getByTestId("stat-success")).toHaveTextContent("2");
    expect(screen.getByTestId("stat-failed")).toHaveTextContent("0");
  });

  it("handles bulk delete banned scopes, error retry for local-only, and partial failure retained items", async () => {
    const user = userEvent.setup();
    const bannedA = makeAccount({
      id: "a",
      email: "a@example.com",
      last_status: "banned",
      target_account_id: 17,
    });
    const bannedB = makeAccount({
      id: "b",
      email: "b<script>@example.com",
      last_status: "banned",
      target_account_id: 18,
      last_sub2api_account_id: 19,
    });
    const okAcct = makeAccount({
      id: "c",
      email: "c@example.com",
      last_status: "success",
    });

    const { api } = createMockApi({ accounts: [bannedA, bannedB, okAcct] });
    render(<App api={api} />);

    const bulkBtn = await screen.findByTestId("btn-delete-banned");
    expect(bulkBtn).toHaveTextContent("批量删除已封禁 (2)");
    expect(bulkBtn).not.toBeDisabled();

    // Selecting one banned account narrows scope label
    await user.click(screen.getByLabelText("选择 b<script>@example.com"));
    expect(bulkBtn).toHaveTextContent("删除选中已封禁 (1)");

    // Unselect so both banned accounts are targeted
    await user.click(screen.getByLabelText("选择 b<script>@example.com"));
    await user.click(screen.getByLabelText("选择 c@example.com"));
    await user.click(screen.getByLabelText("选择 a@example.com"));
    await user.click(screen.getByLabelText("选择 b<script>@example.com"));

    await user.click(bulkBtn);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("确认删除 2 个已封禁账号？");
    expect(dialog).toHaveTextContent("Sub2API #17");
    expect(dialog).toHaveTextContent(/目标 ID #18 与上次写入 ID #19 冲突/);

    // 1. RPC throws error -> dialog stays open for local-only retry
    api.deleteBannedAccounts.mockRejectedValueOnce(new Error("缺少 Sub2API 连接配置"));
    await user.click(within(dialog).getByRole("button", { name: /确认删除/ }));

    expect(await within(dialog).findByTestId("delete-banned-msg")).toHaveTextContent(
      "缺少 Sub2API 连接配置",
    );
    const remoteCb = within(dialog).getByRole("checkbox");
    expect(remoteCb).toBeChecked();
    expect(remoteCb).not.toBeDisabled();

    // Uncheck remote delete -> hint updates -> retry partial failure
    await user.click(remoteCb);
    expect(within(dialog).getByTestId("delete-banned-hint")).toHaveTextContent(/仅清理本地/);

    api.deleteBannedAccounts.mockResolvedValueOnce({
      ok: false,
      delete_remote: false,
      requested_count: 2,
      deleted_local_count: 1,
      deleted_remote_count: 0,
      remote_not_found_count: 0,
      failed_count: 1,
      skipped_ids: [],
      deleted_ids: ["a"],
      deleted_remote_ids: [],
      storage_error: "磁盘写入失败",
      items: [
        {
          entry_id: "a",
          email: "a@example.com",
          account_id: 17,
          local_deleted: true,
          remote_status: "skipped",
          message: "",
        },
        {
          entry_id: "b",
          email: "b<script>@example.com",
          account_id: 18,
          local_deleted: false,
          remote_status: "error",
          message: "<未能删除>",
        },
      ],
      job: makeJob(),
      accounts: [bannedB, okAcct],
    });

    await user.click(within(dialog).getByRole("button", { name: /确认删除/ }));

    expect(api.deleteBannedAccounts).toHaveBeenLastCalledWith({
      entry_ids: ["a", "b"],
      delete_remote: false,
    });

    await waitFor(() => {
      expect(within(dialog).getByText("删除结果")).toBeInTheDocument();
    });
    const retainedList = within(dialog).getByRole("list", { name: "保留的账号" });
    expect(retainedList).toHaveTextContent("b<script>@example.com");
    expect(retainedList).toHaveTextContent("<未能删除>");
    expect(retainedList).not.toHaveTextContent("a@example.com");
    expect(retainedList.querySelector("script")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /确认删除/ })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "关闭" })).toBeInTheDocument();

    // Only deleted selection ("a") cleared; "b" and "c" remain selected
    await user.click(within(dialog).getByRole("button", { name: "关闭" }));
    expect(screen.getByLabelText("选择 b<script>@example.com")).toBeChecked();
    expect(screen.getByLabelText("选择 c@example.com")).toBeChecked();
    expect(screen.getByTestId("btn-batch-run")).toHaveTextContent("批量登入选中 (2)");
  });

  it("supports retry-save, reconcile (with 409 inline message), resolve dialog, and retry-scheduling actions", async () => {
    const user = userEvent.setup();
    const pendingAcct = makeAccount({ id: "p1", email: "pending@example.com" });
    const reconcileAcct = makeAccount({
      id: "r1",
      email: "reconcile@example.com",
      run_result: {
        status: "reconcile_required",
        message: "写入结果不确定",
        stage: "write",
        account_id: null,
        operation_id: "op-r",
        base_url: "https://sub2api.example.com",
        email: "reconcile@example.com",
        run_id: "run-r",
        scheduling: "not_requested",
      },
    });
    const schedAcct = makeAccount({
      id: "s1",
      email: "sched@example.com",
      run_result: {
        status: "success",
        message: "已写入，等待开启调度",
        stage: "written",
        account_id: 99,
        operation_id: "op-s",
        base_url: "https://sub2api.example.com",
        email: "sched@example.com",
        run_id: "run-s",
        scheduling: "pending",
      },
    });

    const jobWithPending = makeJob({
      pending_saves: {
        p1: {
          error: "磁盘暂不可写",
          result: {
            status: "success",
            message: "已回写待补存",
            stage: "written",
            account_id: 55,
            operation_id: "op-p",
            base_url: "https://sub2api.example.com",
            email: "pending@example.com",
            run_id: "run-p",
            scheduling: "enabled",
          },
        },
      },
    });

    const { api } = createMockApi({
      accounts: [pendingAcct, reconcileAcct, schedAcct],
      job: jobWithPending,
    });
    render(<App api={api} />);

    // 1. retry-save
    await user.click(await screen.findByRole("button", { name: "补存结果" }));
    expect(api.handleResultAction).toHaveBeenCalledWith("p1", "retry-save");

    // 2. reconcile returning 409 conflict displays inline message inside the account row
    const conflictErr = Object.assign(new Error("远端匹配到 2 个候选账号 #10、#11"), { status: 409 });
    api.handleResultAction.mockRejectedValueOnce(conflictErr);
    await user.click(screen.getByRole("button", { name: "自动核对" }));
    const reconcileRow = within(screen.getByRole("table"))
      .getByText("reconcile@example.com")
      .closest("tr")!;
    await waitFor(() => {
      expect(within(reconcileRow).getByText("远端匹配到 2 个候选账号 #10、#11")).toBeInTheDocument();
    });

    // 3. manual resolve dialog validates positive integer & submits confirm_written
    await user.click(screen.getByRole("button", { name: "人工确认" }));
    const resolveDialog = await screen.findByRole("dialog");
    expect(resolveDialog).toHaveTextContent("远端匹配到 2 个候选账号 #10、#11");

    await user.click(within(resolveDialog).getByRole("button", { name: "确认已写入" }));
    expect(within(resolveDialog).getByRole("status")).toHaveTextContent("请填写正整数账号 ID。");

    await user.type(within(resolveDialog).getByLabelText("在 Sub2API 中核实的账号 ID"), "10");
    await user.click(within(resolveDialog).getByRole("button", { name: "确认已写入" }));
    expect(api.resolveResult).toHaveBeenCalledWith("r1", {
      action: "confirm_written",
      account_id: 10,
    });

    // 4. retry-scheduling
    await user.click(screen.getByRole("button", { name: "重试开启调度" }));
    expect(api.handleResultAction).toHaveBeenCalledWith("s1", "retry-scheduling");
  });

  it("ticks live 2FA countdown without recreating row DOM nodes or losing checkboxes, refreshes on rollover, and copies fresh TOTP", async () => {
    vi.useFakeTimers();
    const acct = makeAccount({
      id: "t1",
      email: "totp@example.com",
      has_totp: true,
      totp_preview: { code: "123456", remaining: 6, period: 30 },
    });

    const { api } = createMockApi({ accounts: [acct] });
    render(<App api={api} />);

    await act(async () => {
      await Promise.resolve();
    });

    const rowBefore = screen.getByText("totp@example.com").closest("tr")!;
    const checkbox = screen.getByLabelText("选择 totp@example.com") as HTMLInputElement;
    act(() => {
      checkbox.click();
    });
    expect(checkbox).toBeChecked();

    const totpBtn = screen.getByTestId("totp-btn-t1");
    expect(totpBtn).toHaveTextContent("123 456");
    expect(totpBtn).toHaveTextContent("6s");
    expect(totpBtn).not.toHaveClass("is-expiring");

    // Advance 1 second -> 5s (expiring!), same DOM row preserved, checkbox still checked
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText("totp@example.com").closest("tr")).toBe(rowBefore);
    expect(checkbox).toBeChecked();
    expect(totpBtn).toHaveTextContent("5s");
    expect(totpBtn).toHaveClass("is-expiring");

    // Advance 5 more seconds -> rolls over to 0 and triggers getState refresh for fresh code
    api.getState.mockResolvedValueOnce(
      makeState({
        accounts: [
          makeAccount({
            ...acct,
            totp_preview: { code: "654321", remaining: 30, period: 30 },
          }),
        ],
      }),
    );

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });

    expect(totpBtn).toHaveTextContent("654 321");
    expect(totpBtn).toHaveTextContent("30s");
    expect(totpBtn).not.toHaveClass("is-expiring");
    expect(checkbox).toBeChecked();

    // Clicking TOTP button fetches fresh code via getAccountTotp and copies it
    api.getAccountTotp.mockResolvedValueOnce({ code: "999888", remaining: 29, period: 30 });
    await act(async () => {
      totpBtn.click();
      await Promise.resolve();
    });
    expect(api.getAccountTotp).toHaveBeenCalledWith("t1");
    expect(api.writeClipboardText).toHaveBeenCalledWith("999888");
  });

  it("supports search filtering, indeterminate select-all, batch start, and editing an account via modal", async () => {
    const user = userEvent.setup();
    const acct1 = makeAccount({
      id: "a1",
      email: "alpha@example.com",
      display_name: "Alpha Team",
      target_account_id: 73,
    });
    const acct2 = makeAccount({
      id: "a2",
      email: "beta@example.com",
      last_sub2api_account_id: 88,
    });

    const { api } = createMockApi({ accounts: [acct1, acct2] });
    render(<App api={api} />);

    await screen.findByText("alpha@example.com");

    // Partial selection sets indeterminate on select-all checkbox
    const selectAll = screen.getByLabelText("全选当前筛选账号") as HTMLInputElement;
    await user.click(screen.getByLabelText("选择 alpha@example.com"));
    expect(selectAll.checked).toBe(false);
    expect(selectAll.indeterminate).toBe(true);

    // Clicking select-all selects all visible rows
    await user.click(selectAll);
    expect(selectAll.checked).toBe(true);
    expect(screen.getByTestId("btn-batch-run")).toHaveTextContent("批量登入选中 (2)");

    // Start batch selected
    await user.click(screen.getByTestId("btn-batch-run"));
    expect(api.startJob).toHaveBeenCalledWith({ entry_ids: ["a1", "a2"] });

    // Search by #ID filters rows cleanly
    const searchInput = screen.getByLabelText("筛选账号");
    await user.type(searchInput, "#88");
    expect(screen.queryByText("alpha@example.com")).not.toBeInTheDocument();
    expect(screen.getByText("beta@example.com")).toBeInTheDocument();

    // Open EditAccountModal, verify strict target_account_id validation, then save valid fields
    await user.click(screen.getByRole("button", { name: "编辑 beta@example.com" }));
    const dialog = await screen.findByRole("dialog");
    const targetInput = within(dialog).getByLabelText("目标 Sub2API 账号 ID");
    await user.type(targetInput, "12abc");
    await user.click(within(dialog).getByRole("button", { name: "保存修改" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "目标 Sub2API 账号 ID 必须为正整数。",
    );
    expect(api.updateAccount).not.toHaveBeenCalled();

    await user.clear(targetInput);
    await user.type(targetInput, "91");
    const displayNameInput = within(dialog).getByLabelText("显示名称");
    await user.type(displayNameInput, "Beta Ops");
    await user.click(within(dialog).getByRole("button", { name: "保存修改" }));

    await waitFor(() => {
      expect(api.updateAccount).toHaveBeenCalledWith(
        "a2",
        expect.objectContaining({
          email: "beta@example.com",
          target_account_id: 91,
          display_name: "Beta Ops",
        }),
      );
    });
  });
});
