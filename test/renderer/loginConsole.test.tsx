import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "@renderer/App";
import type { AppStateResponse, JobControlResponse, JobSnapshot } from "@shared/types";
import { createMockApi, makeAccount, makeConfig, makeJob, makeState } from "./helpers/mockApi";

describe("LoginConsole & desktop shell contracts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it("displays skipped/banned counts, classifies log lines, and hides retry button when only banned accounts remain", async () => {
    const { api, emitJobSnapshot } = createMockApi();
    render(<App api={api} />);

    await screen.findByTestId("job-step-pill");

    const bannedOnlyJob = makeJob({
      running: false,
      run_id: "banned-batch",
      step: "partial",
      total_count: 3,
      completed_count: 1,
      failed_count: 0,
      banned_count: 1,
      cancelled_count: 0,
      skipped_count: 0,
      reconcile_count: 0,
      login_stage: "account_banned",
      log_cursor: 4,
      items: [
        { entry_id: "1", email: "banned@example.com", status: "banned", message: "已停用", account_id: null },
        { entry_id: "2", email: "ok@example.com", status: "success", message: "成功", account_id: 10 },
      ],
      events: [
        { id: 1, time: "12:00:01", message: "✅ ok@example.com 写入成功" },
        { id: 2, time: "12:00:02", message: "🚫 banned@example.com: OpenAI 账号已被删除或停用" },
        { id: 3, time: "12:00:03", message: "⏹ 已取消" },
        { id: 4, time: "12:00:04", message: "❌ 失败示例" },
      ],
    });

    act(() => {
      emitJobSnapshot({ job: bannedOnlyJob, accounts: [] });
    });

    expect(screen.getByTestId("job-stats-text")).toHaveTextContent(/失败 0.*已封禁 1/);
    expect(screen.getByTestId("job-login-stage")).toHaveTextContent("账号已封禁");
    expect(screen.getByTestId("job-input-notes")).toHaveTextContent(/已封禁账号重试时默认跳过/);
    expect(screen.queryByRole("button", { name: "重试失败／未完成项" })).not.toBeInTheDocument();

    const logBox = screen.getByTestId("job-logs");
    const lines = Array.from(logBox.querySelectorAll(".log-line"));
    expect(lines).toHaveLength(4);
    expect(lines[0]).toHaveClass("ok");
    expect(lines[1]).toHaveClass("banned");
    expect(lines[2]).toHaveClass("warn");
    expect(lines[3]).toHaveClass("err");

    // When a skipped/error item also exists, retry button appears & skipped count shows
    act(() => {
      emitJobSnapshot({
        job: {
          ...bannedOnlyJob,
          skipped_count: 1,
          items: [
            ...bannedOnlyJob.items,
            { entry_id: "3", email: "skip@example.com", status: "skipped", message: "已跳过", account_id: null },
          ],
          events: [{ id: 5, time: "12:00:05", message: "⏭ skip@example.com 已跳过" }],
          log_cursor: 5,
        },
        accounts: [],
      });
    });

    expect(screen.getByTestId("job-stats-text")).toHaveTextContent(/已跳过 1.*已封禁 1/);
    expect(screen.getByRole("button", { name: "重试失败／未完成项" })).toBeInTheDocument();
    expect(logBox.querySelectorAll(".log-line")).toHaveLength(5);
    expect(logBox.querySelectorAll(".log-line")[4]).toHaveClass("warn");
  });

  it("handles headless, switching_to_visible, and visible browser states across console and queue rows", async () => {
    const acct = makeAccount({ id: "a", email: "first@example.com" });
    const { api, emitJobSnapshot } = createMockApi({ accounts: [acct] });
    render(<App api={api} />);

    await screen.findByText("first@example.com");

    const baseRunning = makeJob({
      running: true,
      run_id: "run-headless",
      current_entry_id: "a",
      current_email: "first@example.com",
      current_index: 1,
      total_count: 1,
      items: [{ entry_id: "a", email: "first@example.com", status: "running", message: "", account_id: null }],
    });

    // 1. Hidden background Chrome logging_in with show-browser available
    act(() => {
      emitJobSnapshot({
        job: {
          ...baseRunning,
          step: "logging_in",
          login_stage: "email",
          browser_visible: false,
          can_show_browser: true,
        },
        accounts: [acct],
      });
    });
    expect(screen.getByTestId("btn-show-browser")).toBeInTheDocument();
    expect(screen.getByTestId("job-login-stage")).toHaveTextContent("输入邮箱 · 后台隐藏");
    const queueRow = within(screen.getByRole("table"))
      .getByText("first@example.com")
      .closest("tr");
    expect(queueRow).toHaveTextContent(
      "正在后台隐藏运行 Chrome，需人工确认时会自动切到前台",
    );
    expect(screen.queryByTestId("waiting-banner")).not.toBeInTheDocument();

    // 2. Switching to visible during waiting_user does NOT append "Chrome 窗口已显示"
    act(() => {
      emitJobSnapshot({
        job: {
          ...baseRunning,
          step: "waiting_user",
          login_stage: "switching_to_visible",
          browser_visible: true,
          can_show_browser: false,
          waiting_reason: "检测到 Cloudflare 验证，正在切到前台",
          wait_remaining_seconds: 119,
        },
        accounts: [acct],
      });
    });
    expect(screen.queryByTestId("btn-show-browser")).not.toBeInTheDocument();
    expect(screen.getByTestId("waiting-title")).toHaveTextContent("正在将 Chrome 切到前台");
    expect(screen.getByTestId("waiting-reason")).toHaveTextContent("检测到 Cloudflare 验证，正在切到前台");
    expect(screen.getByTestId("job-login-stage")).toHaveTextContent("正在将 Chrome 切到前台 · 剩余 119 秒");

    // 3. Waiting user while browser_visible: false still shows switching title
    act(() => {
      emitJobSnapshot({
        job: {
          ...baseRunning,
          step: "waiting_user",
          login_stage: "human_verification",
          browser_visible: false,
          can_show_browser: false,
          waiting_reason: "检测到人机验证",
        },
        accounts: [acct],
      });
    });
    expect(screen.getByTestId("waiting-title")).toHaveTextContent("正在将 Chrome 切到前台");
    expect(screen.getByTestId("job-login-stage")).toHaveTextContent("人机验证 · 后台隐藏");

    // 4. Visible Chrome window restores normal waiting title & visible suffix
    act(() => {
      emitJobSnapshot({
        job: {
          ...baseRunning,
          step: "waiting_user",
          login_stage: "human_verification",
          browser_visible: true,
          can_show_browser: false,
          waiting_reason: "请完成人机验证",
          wait_remaining_seconds: 95,
        },
        accounts: [acct],
      });
    });
    expect(screen.getByTestId("waiting-title")).toHaveTextContent("需要你在 Chrome 窗口中手动完成");
    expect(screen.getByTestId("job-login-stage")).toHaveTextContent("人机验证 · Chrome 窗口已显示 · 剩余 95 秒");

    // 5. Non-browser phase (exchanging) omits browser mode suffix
    act(() => {
      emitJobSnapshot({
        job: {
          ...baseRunning,
          step: "exchanging",
          login_stage: "waiting_callback",
          browser_visible: false,
          can_show_browser: false,
        },
        accounts: [acct],
      });
    });
    expect(screen.getByTestId("job-login-stage")).toHaveTextContent("等待回调");
  });

  it("invokes controlJob('show-browser'), guards double-click, updates state, and handles 409 error without success toast", async () => {
    const user = userEvent.setup();
    const acct = makeAccount({ id: "a", email: "first@example.com" });
    const initialRunning = makeJob({
      running: true,
      run_id: "run-sb",
      step: "logging_in",
      login_stage: "email",
      browser_visible: false,
      can_show_browser: true,
      current_entry_id: "a",
      current_email: "first@example.com",
      current_index: 1,
      total_count: 1,
    });

    const { api, emitJobSnapshot } = createMockApi({ accounts: [acct], job: initialRunning });
    let resolveFirst!: (val: JobControlResponse) => void;
    api.controlJob.mockImplementationOnce(
      () => new Promise<JobControlResponse>((resolve) => { resolveFirst = resolve; }),
    );

    render(<App api={api} />);

    const showBtn = await screen.findByTestId("btn-show-browser");
    await user.click(showBtn);
    expect(showBtn).toBeDisabled();
    expect(api.controlJob).toHaveBeenCalledTimes(1);
    expect(api.controlJob).toHaveBeenCalledWith("show-browser");

    await act(async () => {
      resolveFirst({
        ok: true,
        job: {
          ...initialRunning,
          login_stage: "switching_to_visible",
          browser_visible: false,
          can_show_browser: false,
        },
        accounts: [acct],
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("btn-show-browser")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("job-login-stage")).toHaveTextContent("正在将 Chrome 切到前台");
    expect(screen.getByTestId("toast-stack")).toHaveTextContent("正在将 Chrome 切到前台...");

    // Re-expose button and simulate 409 error
    act(() => {
      emitJobSnapshot({ job: initialRunning, accounts: [acct] });
    });
    const conflict = Object.assign(new Error("当前没有可显示的后台浏览器窗口。"), { status: 409 });
    api.controlJob.mockRejectedValueOnce(conflict);

    await user.click(screen.getByTestId("btn-show-browser"));
    await waitFor(() => {
      expect(screen.getByTestId("job-msg")).toHaveTextContent("当前没有可显示的后台浏览器窗口。");
    });
    expect(screen.getByTestId("job-msg")).toHaveClass("err");
  });

  it("masks helper password in DOM, supports copying credentials, and submits manual callback payload", async () => {
    const user = userEvent.setup();
    const runningWithHelper = makeJob({
      running: true,
      run_id: "run-cb",
      step: "waiting_user",
      current_entry_id: "entry-9",
      current_email: "helper@example.com",
      current_index: 1,
      total_count: 1,
      accepts_callback: true,
      waiting_reason: "请完成验证",
      browser_visible: true,
      helper: {
        entry_id: "entry-9",
        email: "helper@example.com",
        password: "UltraSecretPassword!99",
        has_totp: true,
        totp: { code: "456789", remaining: 20, period: 30 },
        mode: "smart",
        target_account_id: null,
      },
    });

    const { api } = createMockApi({ job: runningWithHelper });
    render(<App api={api} />);

    const helperBox = await screen.findByTestId("helper-box");
    expect(helperBox.textContent).not.toContain("UltraSecretPassword!99");
    expect(screen.getByTestId("helper-password-mask")).toHaveTextContent("••••••••••");
    expect(screen.getByTestId("helper-totp-spotlight")).toHaveTextContent("456 789");

    await user.click(screen.getByRole("button", { name: "复制密码" }));
    expect(api.writeClipboardText).toHaveBeenCalledWith("UltraSecretPassword!99");

    // Manual callback fallback visible & sends { callback_url, run_id, item_id }
    const cbDetails = screen.getByTestId("manual-callback-details");
    await user.click(cbDetails.querySelector("summary")!);
    const cbInput = screen.getByLabelText("手动回调 URL");
    await user.type(cbInput, "http://localhost:1455/auth/callback?code=abc&state=xyz");
    await user.click(screen.getByRole("button", { name: "提交回调" }));

    expect(api.submitManualCallback).toHaveBeenCalledWith({
      callback_url: "http://localhost:1455/auth/callback?code=abc&state=xyz",
      run_id: "run-cb",
      item_id: "entry-9",
    });
  });

  it("renders macOS inset clearance on darwin and displays DesktopRuntimeNotice when preload bridge is missing", async () => {
    const { api } = createMockApi();
    const { unmount } = render(<App api={api} />);
    await waitFor(() => {
      expect(screen.getByTestId("titlebar")).toHaveClass("is-darwin");
    });
    unmount();

    render(<App api={null} />);
    expect(screen.getByText(/未检测到 Electron 桌面端桥接/)).toBeInTheDocument();
  });

  it("supports cancel/skip/extend-wait/resume controls, copy logs, and active-job jump pill from other views", async () => {
    const user = userEvent.setup();
    const runningJob = makeJob({
      running: true,
      run_id: "run-ctrl",
      step: "waiting_user",
      current_entry_id: "a",
      current_email: "ctrl@example.com",
      current_index: 1,
      total_count: 2,
      can_skip: true,
      can_extend_wait: true,
      waiting_reason: "请完成验证",
      browser_visible: true,
      events: [{ id: 1, time: "10:00:00", message: "开始登录" }],
      log_cursor: 1,
    });

    const { api, emitJobSnapshot } = createMockApi({ job: runningJob });
    render(<App api={api} initialView="settings" />);

    // Jump pill appears in TitleBar when job runs while on another view
    const jumpBtn = await screen.findByRole("button", { name: /等待人工操作 \(1\/2\)/ });
    await user.click(jumpBtn);

    // Now on Workbench console
    await user.click(await screen.findByRole("button", { name: "跳过当前账号" }));
    expect(api.controlJob).toHaveBeenCalledWith("skip");

    await user.click(screen.getByRole("button", { name: "延长等待 180 秒" }));
    expect(api.controlJob).toHaveBeenCalledWith("extend-wait");

    await user.click(screen.getByRole("button", { name: "取消当前任务" }));
    expect(api.cancelJob).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "复制日志" }));
    expect(api.writeClipboardText).toHaveBeenCalledWith("[10:00:00] 开始登录");

    // Stopped with pending item -> shows 续跑未执行项
    act(() => {
      emitJobSnapshot({
        job: makeJob({
          running: false,
          run_id: "run-ctrl",
          step: "interrupted",
          total_count: 2,
          items: [
            { entry_id: "a", email: "ctrl@example.com", status: "cancelled", message: "", account_id: null },
            { entry_id: "b", email: "next@example.com", status: "pending", message: "", account_id: null },
          ],
        }),
        accounts: [],
      });
    });

    await user.click(screen.getByRole("button", { name: "续跑未执行项" }));
    expect(api.controlJob).toHaveBeenCalledWith("resume");
  });

  it("refreshes helper.totp on 30s rollover via getJobStatus while a job is running and guards re-entrancy", async () => {
    vi.useFakeTimers();
    const initialRunning = makeJob({
      running: true,
      run_id: "run-totp",
      step: "waiting_user",
      current_entry_id: "e1",
      current_email: "waiting@example.com",
      current_index: 1,
      total_count: 1,
      waiting_reason: "请输入动态验证码",
      browser_visible: true,
      helper: {
        entry_id: "e1",
        email: "waiting@example.com",
        password: "Secret",
        has_totp: true,
        totp: { code: "111222", remaining: 2, period: 30 },
        mode: "smart",
        target_account_id: null,
      },
    });

    const { api } = createMockApi({ accounts: [], job: initialRunning });
    let resolveStatus!: (snap: JobSnapshot) => void;
    api.getJobStatus.mockImplementationOnce(
      () =>
        new Promise<JobSnapshot>((resolve) => {
          resolveStatus = resolve;
        }),
    );

    render(<App api={api} />);
    await act(async () => {
      await Promise.resolve();
    });

    const spotlight = screen.getByTestId("helper-totp-spotlight");
    expect(spotlight).toHaveTextContent("111 222");
    expect(spotlight).toHaveTextContent("2s");

    // Advance 2 seconds -> triggers getJobStatus()
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(api.getJobStatus).toHaveBeenCalledTimes(1);

    // Another tick while still in-flight does not trigger duplicate getJobStatus()
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(api.getJobStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStatus({
        job: {
          ...initialRunning,
          helper: {
            ...initialRunning.helper!,
            totp: { code: "333444", remaining: 30, period: 30 },
          },
        },
        accounts: [],
      });
      await Promise.resolve();
    });

    expect(spotlight).toHaveTextContent("333 444");
    expect(spotlight).toHaveTextContent("30s");
  });

  it("prevents stale getState() and getJobStatus() responses from clobbering newer onJobSnapshot pushes", async () => {
    vi.useFakeTimers();
    const { api, emitJobSnapshot } = createMockApi();

    // Case 1: initial getState() resolves AFTER a live onJobSnapshot push
    let resolveInitialState!: (state: AppStateResponse) => void;
    api.getState.mockImplementationOnce(
      () =>
        new Promise<AppStateResponse>((resolve) => {
          resolveInitialState = resolve;
        }),
    );

    render(<App api={api} />);

    // Let runSerialized start the in-flight getState() IPC request
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.getState).toHaveBeenCalledTimes(1);

    const pushedAcct = makeAccount({
      id: "live-1",
      email: "live@example.com",
      has_totp: true,
      totp_preview: { code: "555666", remaining: 1, period: 30 },
    });
    const pushedRunningJob = makeJob({
      running: true,
      run_id: "live-run",
      step: "logging_in",
      current_entry_id: "live-1",
      current_email: "live@example.com",
      current_index: 1,
      total_count: 1,
      login_stage: "email",
      browser_visible: false,
    });

    act(() => {
      emitJobSnapshot({ job: pushedRunningJob, accounts: [pushedAcct] });
    });

    expect(screen.getByTestId("job-step-pill")).toHaveTextContent("浏览器登录");
    expect(screen.getByText("live@example.com")).toBeInTheDocument();

    // Now stale getState() resolves with idle job & empty accounts, but valid meta/config
    await act(async () => {
      resolveInitialState(
        makeState({
          config: makeConfig({ base_url: "https://hydrated.example.com" }),
          accounts: [],
          job: makeJob({ running: false, step: "idle" }),
          meta: {
            service: "sub2api-oauth-helper",
            version: "0.2.0",
            platform: "darwin",
            data_path: "/tmp/hydrated/state.json",
          },
        }),
      );
      await Promise.resolve();
    });

    // Live job & pushed account are preserved, while meta still applied
    expect(screen.getByTestId("job-step-pill")).toHaveTextContent("浏览器登录");
    expect(screen.getByText("live@example.com")).toBeInTheDocument();
    expect(screen.getByText("v0.2.0")).toBeInTheDocument();

    // Case 2: rollover getJobStatus() resolves AFTER a newer onJobSnapshot push
    let resolveStaleStatus!: (snap: JobSnapshot) => void;
    api.getJobStatus.mockImplementationOnce(
      () =>
        new Promise<JobSnapshot>((resolve) => {
          resolveStaleStatus = resolve;
        }),
    );

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(api.getJobStatus).toHaveBeenCalledTimes(1);

    // Newer push transitions job to exchanging
    act(() => {
      emitJobSnapshot({
        job: { ...pushedRunningJob, step: "exchanging", login_stage: "waiting_callback" },
        accounts: [makeAccount({ ...pushedAcct, totp_preview: { code: "777888", remaining: 29, period: 30 } })],
      });
    });
    expect(screen.getByTestId("job-step-pill")).toHaveTextContent("回写中转");

    // Stale getJobStatus() resolves with older step -> must be ignored
    await act(async () => {
      resolveStaleStatus({
        job: { ...pushedRunningJob, step: "waiting_user", waiting_reason: "stale" },
        accounts: [pushedAcct],
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId("job-step-pill")).toHaveTextContent("回写中转");
    expect(screen.getByTestId("totp-btn-live-1")).toHaveTextContent("777 888");
  });
});
