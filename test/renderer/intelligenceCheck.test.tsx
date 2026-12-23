/// <reference lib="es2024.promise" />
import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "@renderer/App";
import type { RemoteAccountView } from "@shared/remoteSync";
import { getSvgPreview } from "@renderer/lib/svgPreview";
import { INTELLIGENCE_CHECK_PROMPT, type IntelligenceCheckResult } from "@shared/intelligenceCheck";
import { createMockApi, makeAccount, makeConfig, makeJob, makeSyncSnapshot } from "./helpers/mockApi";
import pelican from "./fixtures/pelican.svg?raw";

const accounts = [{ id: 14, name: "First" }, { id: 22, email: "chosen@example.com" }];
const text = `结果如下：\n\n\`\`\`svg\n${pelican}\n\`\`\`\n`;
const response = { text, incomplete: false, model: "gpt-5.4", reasoning_effort: "xhigh" };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

it("runs only on demand for the selected account, model and effort, retaining an in-flight review across views", async () => {
  const user = userEvent.setup();
  const { api } = createMockApi();
  const pending = Promise.withResolvers<IntelligenceCheckResult>();
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts }));
  api.listCheckModels.mockResolvedValue(["gpt-5.5", "gpt-5.4"]);
  api.runIntelligenceCheck.mockReturnValue(pending.promise);
  render(<App api={api} />);
  await user.click(screen.getByRole("button", { name: "降智检测" }));
  expect(await screen.findByText(INTELLIGENCE_CHECK_PROMPT)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "开始检测" })).toBeDisabled();
  await screen.findByRole("option", { name: /chosen@example.com/ });
  await user.selectOptions(screen.getByLabelText("账号"), "22");
  expect(api.listCheckModels).toHaveBeenCalledExactlyOnceWith({ account_id: 22, check_identity: "test-22" });
  await user.selectOptions(screen.getByLabelText("模型"), "gpt-5.4");
  await user.selectOptions(screen.getByLabelText("思考程度"), "xhigh");
  expect(api.runIntelligenceCheck).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "开始检测" }));
  expect(api.runIntelligenceCheck).toHaveBeenCalledExactlyOnceWith({
    account_id: 22, check_identity: "test-22", model: "gpt-5.4", reasoning_effort: "xhigh",
  });
  expect(screen.getByLabelText("账号")).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "录入账号" }));
  await act(async () => pending.resolve(response));
  await user.click(screen.getByRole("button", { name: "降智检测" }));
  const img = await screen.findByRole("img", { name: /鹈鹕骑自行车/ });
  expect(decodeURIComponent(img.getAttribute("src")!.split(",")[1])).toBe(pelican.trim());
  expect(document.querySelector("animateMotion")).toBeNull();
  await user.click(screen.getByRole("button", { name: "模型原文" }));
  expect(document.querySelector("pre")?.textContent).toBe(text);
  await user.click(screen.getByRole("button", { name: "复制原文" }));
  expect(api.writeClipboardText).toHaveBeenCalledExactlyOnceWith(text);
});

it("ignores stale model lists and allows manual model entry when discovery fails", async () => {
  const user = userEvent.setup();
  const { api } = createMockApi();
  const stale = Promise.withResolvers<string[]>();
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts }));
  api.listCheckModels.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error("列表不可用"));
  const unsafe = '<svg onload="alert(1)"><script>alert(1)</script></svg>';
  api.runIntelligenceCheck.mockResolvedValue({ ...response, text: unsafe });
  render(<App api={api} initialView="check" />);
  await screen.findByRole("option", { name: /First/ });
  await user.selectOptions(screen.getByLabelText("账号"), "14");
  await user.selectOptions(screen.getByLabelText("账号"), "22");
  await act(async () => stale.resolve(["outdated-model"]));
  expect(screen.queryByText("outdated-model")).not.toBeInTheDocument();
  const input = await screen.findByLabelText("模型 ID");
  await user.type(input, "bad model");
  expect(screen.getByRole("button", { name: "开始检测" })).toBeDisabled();
  await user.clear(input);
  await user.type(input, "gpt-5.4");
  await user.click(screen.getByRole("button", { name: "开始检测" }));
  expect(await screen.findByText(/仅显示模型原文/)).toBeInTheDocument();
  expect(document.querySelector("pre")?.textContent).toBe(unsafe);
  expect(document.querySelector("img, script, [onload]")).toBeNull();
});

it("refreshes models only on successful manual sync, ignoring older replies and retaining valid choices", async () => {
  const user = userEvent.setup();
  const { api } = createMockApi();
  const stale = Promise.withResolvers<string[]>();
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts }));
  api.listCheckModels.mockResolvedValueOnce(["gpt-5.5", "gpt-5.4"]).mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(["gpt-5.3", "gpt-5.4"]).mockResolvedValue(["gpt-5.3"]);
  render(<App api={api} initialView="check" />);
  await screen.findByRole("option", { name: /First/ });
  await user.selectOptions(screen.getByLabelText("账号"), "14");
  const model = screen.getByLabelText("模型");
  const sync = screen.getByRole("button", { name: "同步账号" });
  await user.selectOptions(model, "gpt-5.4");
  await user.click(sync);
  expect(screen.getByRole("button", { name: "开始检测" })).toBeDisabled();
  await user.click(sync);
  expect(model).toHaveValue("gpt-5.4");
  await act(async () => stale.resolve(["obsolete"]));
  expect(within(model).queryByText("obsolete")).not.toBeInTheDocument();
  expect(within(model).getByText("gpt-5.3")).toBeInTheDocument();
  api.syncRemoteOpenAIAccounts.mockRejectedValueOnce(new Error("同步失败"));
  await user.click(sync);
  expect(api.listCheckModels).toHaveBeenCalledTimes(3);
  expect(model).toHaveValue("gpt-5.4");
  await user.click(sync);
  expect(model).toHaveValue("gpt-5.3");
  await user.selectOptions(model, "");
  await user.type(screen.getByLabelText("模型 ID"), "custom-model");
  await user.click(sync);
  expect(screen.getByLabelText("模型 ID")).toHaveValue("custom-model");
  expect(screen.getByRole("button", { name: "开始检测" })).toBeEnabled();
});

it("allows a new check after cancellation and shows upstream failures without inventing a result", async () => {
  const user = userEvent.setup();
  const { api } = createMockApi();
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts }));
  api.listCheckModels.mockResolvedValue(["gpt-5.4"]);
  const pending = Promise.withResolvers<null>();
  api.runIntelligenceCheck.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error("账号额度不足"));
  api.cancelIntelligenceCheck.mockImplementation(async () => { pending.resolve(null); return { ok: true }; });
  render(<App api={api} initialView="check" />);
  await screen.findByRole("option", { name: /First/ });
  await user.selectOptions(screen.getByLabelText("账号"), "14");
  await user.click(screen.getByRole("button", { name: "开始检测" }));
  await user.click(screen.getByRole("button", { name: "取消检测" }));
  await user.click(await screen.findByRole("button", { name: "开始检测" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("账号额度不足");
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
});

const alpha = { id: 7, label: "开发 #7" };
const beta = { id: 17, label: "开发 #17" };
const grouped: RemoteAccountView[] = [
  { id: 14, name: "First", groupMemberships: [alpha], healthCategory: "healthy", planType: "pro" },
  { id: 22, email: "shared@example.com", groupMemberships: [alpha, beta], healthCategory: "healthy", planType: "plus" },
  { id: 33, name: "Third", groupMemberships: [beta], healthCategory: "paused", planType: "plus" },
  { id: 44, name: "Fourth", groupMemberships: [], healthCategory: "healthy", planType: "plus" },
];

async function openPicker() {
  const user = userEvent.setup();
  const { api } = createMockApi();
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts: grouped }));
  api.listCheckModels.mockResolvedValue(["gpt-5.5", "gpt-5.4"]);
  render(<App api={api} initialView="check" />);
  await screen.findByRole("option", { name: /First/ });
  await user.click(screen.getByRole("button", { name: "批量选择" }));
  return { api, user, picker: within(screen.getByRole("dialog", { name: "批量选择检测账号" })) };
}

it("refreshes the first account on identity, email, plan and authorization changes but not ordinary workbench polls", async () => {
  const { api, user, picker } = await openPicker();
  await user.click(picker.getByRole("checkbox", { name: /全选筛选结果/ }));
  await user.click(picker.getByRole("button", { name: "确认选择" }));
  await user.selectOptions(screen.getByLabelText("模型"), "gpt-5.4");
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /工作台/ })); });
  let first = { ...grouped[0], current_concurrency: 1 };
  const second = { ...grouped[1], checkIdentity: "different-second" };
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({
    accounts: [first, second], synced_at: "2026-12-10 20:00:05",
  }));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(api.listCheckModels).toHaveBeenCalledOnce();
  const changes = [
    { checkIdentity: "new-first" }, { email: "changed@example.com" }, { planType: "plus" },
    { status: "expired" }, { healthCategory: "error" as const },
  ];
  for (const [index, change] of changes.entries()) {
    first = { ...first, ...change };
    api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts: [first, second] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(api.listCheckModels).toHaveBeenCalledTimes(index + 2);
    expect(api.listCheckModels).toHaveBeenLastCalledWith({ account_id: 14, check_identity: "new-first" });
  }
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "降智检测" })); });
  expect(screen.getByLabelText("模型")).toHaveValue("gpt-5.4");
  expect(screen.getByRole("button", { name: "开始批量检测 (2)" })).toBeEnabled();
});

it("explains unavailable accounts in both pickers and excludes them from groups, select-all and runs", async () => {
  const user = userEvent.setup();
  const { api } = createMockApi();
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts: [
    grouped[0], { ...grouped[1], checkUnavailableReason: "与另一个账号冲突" },
    { ...grouped[2], checkIdentity: undefined, checkUnavailableReason: "影子账号" },
    grouped[3], { id: 55, name: "Unbound", checkIdentity: undefined },
  ] }));
  api.listCheckModels.mockResolvedValue(["gpt-5.4"]);
  api.runIntelligenceCheck.mockResolvedValue(response);
  render(<App api={api} initialView="check" />);
  expect(await screen.findByRole("option", { name: /shared@example.com.*冲突/ })).toBeDisabled();
  expect(screen.getByRole("option", { name: /Third.*影子账号/ })).toBeDisabled();
  expect(screen.getByRole("option", { name: /Unbound.*重新同步/ })).toBeDisabled();
  await user.selectOptions(screen.getByLabelText("账号"), "22");
  expect(api.listCheckModels).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "批量选择" }));
  const picker = within(screen.getByRole("dialog"));
  const conflict = picker.getByRole("checkbox", { name: /账号 #22/ });
  expect(conflict).toBeDisabled();
  expect(conflict).toHaveAccessibleDescription("与另一个账号冲突");
  expect(picker.getByRole("checkbox", { name: /账号 #33/ })).toHaveAccessibleDescription("影子账号");
  expect(picker.getByRole("checkbox", { name: /账号 #55/ })).toBeDisabled();
  expect(picker.getByRole("option", { name: "开发 #7 (1)" })).toBeInTheDocument();
  expect(picker.queryByRole("option", { name: /开发 #17/ })).not.toBeInTheDocument();
  expect(picker.getByRole("option", { name: "未分组 (1)" })).toBeInTheDocument();
  const search = picker.getByLabelText("搜索检测账号");
  await user.type(search, "shared");
  expect(picker.getByRole("checkbox", { name: "全选筛选结果 (0)" })).toBeDisabled();
  await user.clear(search);
  const all = picker.getByRole("checkbox", { name: "全选筛选结果 (2)" });
  await user.click(all);
  expect(all).toBeChecked();
  expect(conflict).not.toBeChecked();
  expect(picker.getByText("已选 2 / 2 个账号")).toBeInTheDocument();
  await user.click(picker.getByRole("button", { name: "确认选择" }));
  await user.click(screen.getByRole("button", { name: "开始批量检测 (2)" }));
  expect(api.runIntelligenceCheck.mock.calls.map(([req]) => req.account_id)).toEqual([14, 44]);
});

it("prunes unavailable and removed draft IDs and clears vanished group, ungrouped and plan filters", async () => {
  const user = userEvent.setup();
  const local = makeAccount();
  const { api, emitJobSnapshot } = createMockApi({ accounts: [local] });
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts: grouped }));
  api.listCheckModels.mockResolvedValue(["gpt-5.4"]);
  render(<App api={api} initialView="check" />);
  await screen.findByRole("option", { name: /First/ });
  await user.selectOptions(screen.getByLabelText("账号"), "22");
  await user.click(screen.getByRole("button", { name: "批量选择" }));
  const picker = within(screen.getByRole("dialog"));
  await user.click(picker.getByRole("checkbox", { name: /全选筛选结果/ }));
  const group = picker.getByLabelText("分组");
  await user.selectOptions(group, "17");
  await user.selectOptions(picker.getByLabelText("套餐"), "plus");

  let revision = 0;
  async function refresh(accounts: RemoteAccountView[]) {
    api.getCachedRemoteSync.mockResolvedValueOnce(makeSyncSnapshot({ accounts }));
    await act(async () => emitJobSnapshot({
      job: makeJob(), accounts: [{ ...local, email: `changed-${++revision}@example.com` }],
    }));
  }
  await refresh([grouped[0], { ...grouped[1], checkUnavailableReason: "账号冲突" }, { ...grouped[3], planType: "pro" }]);
  expect(group).toHaveValue("");
  expect(picker.getByLabelText("套餐")).toHaveValue("");
  expect(picker.getByText("已选 2 / 2 个账号")).toBeInTheDocument();
  expect(picker.getByRole("checkbox", { name: /账号 #22/ })).not.toBeChecked();
  expect(picker.getByRole("checkbox", { name: /账号 #44/ })).toBeChecked();
  await user.selectOptions(group, "ungrouped");
  await user.selectOptions(picker.getByLabelText("套餐"), "pro");
  await refresh([{ ...grouped[0], planType: undefined }, { ...grouped[3], groupMemberships: [alpha], planType: undefined }]);
  expect(group).toHaveValue("");
  expect(picker.queryByLabelText("套餐")).not.toBeInTheDocument();
  expect(picker.getByRole("checkbox", { name: "全选筛选结果 (2)" })).toBeChecked();
  await refresh(grouped);
  expect(group).toHaveValue("");
  expect(picker.getByLabelText("套餐")).toHaveValue("");
  expect(picker.getByText("已选 2 / 4 个账号")).toBeInTheDocument();
  await user.click(picker.getByRole("button", { name: "确认选择" }));
  expect(api.listCheckModels).toHaveBeenLastCalledWith({ account_id: 14, check_identity: "test-14" });
  expect(screen.getByRole("button", { name: "开始批量检测 (2)" })).toBeEnabled();
});

it("contains keyboard focus, blocks background checks and restores the current opener in StrictMode", async () => {
  const user = userEvent.setup();
  const { api } = createMockApi();
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts }));
  api.listCheckModels.mockResolvedValue(["gpt-5.4"]);
  render(<StrictMode><App api={api} initialView="check" /></StrictMode>);
  await screen.findByRole("option", { name: /First/ });
  await user.selectOptions(screen.getByLabelText("账号"), "14");
  const start = screen.getByRole("button", { name: "开始检测" });
  const trigger = screen.getByRole("button", { name: "批量选择" });
  expect(start).toBeEnabled();
  await user.click(trigger);
  const picker = within(screen.getByRole("dialog"));
  const search = picker.getByLabelText("搜索检测账号");
  expect(search).toHaveFocus();
  await user.tab({ shift: true });
  expect(picker.getByRole("button", { name: "关闭弹窗" })).toHaveFocus();
  await user.tab({ shift: true });
  expect(picker.getByRole("button", { name: "确认选择" })).toHaveFocus();
  await user.tab();
  expect(picker.getByRole("button", { name: "关闭弹窗" })).toHaveFocus();
  await user.click(picker.getByRole("checkbox", { name: /账号 #22/ }));
  expect(start).toBeDisabled();
  await user.click(start);
  screen.getByLabelText("模型").focus();
  expect(search).toHaveFocus();
  await user.keyboard("{Enter}{Escape}");
  expect(api.runIntelligenceCheck).not.toHaveBeenCalled();
  expect(trigger).toHaveFocus();
  expect(start).toBeEnabled();
  await user.click(trigger);
  await user.click(screen.getByRole("checkbox", { name: /账号 #22/ }));
  await user.click(screen.getByRole("button", { name: "确认选择" }));
  const edit = screen.getByRole("button", { name: /修改选择/ });
  expect(edit).toHaveFocus();
  await user.click(edit);
  expect(screen.getByRole("button", { name: "开始批量检测 (2)" })).toBeDisabled();
  await user.keyboard("{Escape}");
  expect(edit).toHaveFocus();
});

it("unions overlapping groups, runs sequentially with the same settings and retains each response or failure", async () => {
  const { api, user, picker } = await openPicker();
  const first = Promise.withResolvers<IntelligenceCheckResult>();
  api.runIntelligenceCheck.mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error("额度不足"))
    .mockResolvedValueOnce({ ...response, text: "第三个账号未返回动画" });
  const group = picker.getByLabelText("分组");
  const all = picker.getByRole("checkbox", { name: /全选筛选结果/ });
  await user.selectOptions(group, "7");
  expect(picker.queryByRole("checkbox", { name: /Third/ })).not.toBeInTheDocument();
  await user.click(all);
  await user.selectOptions(group, "17");
  expect(all).toBePartiallyChecked();
  await user.click(all);
  expect(picker.getByText("已选 3 / 4 个账号")).toBeInTheDocument();
  expect(api.listCheckModels).not.toHaveBeenCalled();
  await user.click(picker.getByRole("button", { name: "确认选择" }));
  expect(api.listCheckModels).toHaveBeenCalledExactlyOnceWith({ account_id: 14, check_identity: "test-14" });
  await user.selectOptions(screen.getByLabelText("模型"), "gpt-5.4");
  await user.selectOptions(screen.getByLabelText("思考程度"), "xhigh");
  await user.selectOptions(screen.getByLabelText("并发数"), "1");
  await user.click(screen.getByRole("button", { name: "开始批量检测 (3)" }));
  expect(api.runIntelligenceCheck).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: /修改选择/ })).toBeDisabled();
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({
    accounts: [grouped[0], { ...grouped[1], checkIdentity: "replacement-22" }, grouped[2]],
  }));
  await user.click(screen.getByRole("button", { name: /工作台/ }));
  await user.click(screen.getByRole("button", { name: "降智检测" }));
  await act(async () => first.resolve(response));
  expect(api.runIntelligenceCheck.mock.calls).toEqual([14, 22, 33].map((account_id) => [
    { account_id, check_identity: `test-${account_id}`, model: "gpt-5.4", reasoning_effort: "xhigh" },
  ]));
  expect(screen.getByText("已完成 3 / 3")).toBeInTheDocument();
  expect(screen.getByRole("img", { name: /鹈鹕/ })).toBeInTheDocument();
  expect(screen.getByText("第三个账号未返回动画")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "查看账号 #14 详情" }));
  await user.click(screen.getByRole("button", { name: "下一个账号" }));
  expect(screen.getByRole("alert")).toHaveTextContent(/#22.*额度不足/);
  await user.selectOptions(screen.getByLabelText("查看账号结果"), "2");
  expect(screen.getByText("第三个账号未返回动画")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "复制原文" }));
  expect(api.writeClipboardText).toHaveBeenCalledExactlyOnceWith("第三个账号未返回动画");
  await user.selectOptions(screen.getByLabelText("查看账号结果"), "0");
  expect(screen.getByRole("img", { name: /鹈鹕/ })).toBeInTheDocument();
});

it("combines status, plan, ungrouped and keyword filters and discards edits on Escape", async () => {
  const { api, user, picker } = await openPicker();
  await user.selectOptions(picker.getByLabelText("账号状态"), "healthy");
  await user.selectOptions(picker.getByLabelText("套餐"), "plus");
  expect(picker.getByText("全选筛选结果 (2)")).toBeInTheDocument();
  await user.type(picker.getByLabelText("搜索检测账号"), "SHARED@");
  await user.click(picker.getByRole("checkbox", { name: "全选筛选结果 (1)" }));
  await user.clear(picker.getByLabelText("搜索检测账号"));
  await user.selectOptions(picker.getByLabelText("分组"), "ungrouped");
  await user.click(picker.getByRole("checkbox", { name: /Fourth/ }));
  await user.selectOptions(picker.getByLabelText("分组"), "");
  await user.click(picker.getByRole("checkbox", { name: "仅看已选" }));
  expect(picker.getByText("已选 2 / 4 个账号")).toBeInTheDocument();
  await user.click(picker.getByRole("button", { name: "确认选择" }));
  expect(api.listCheckModels).toHaveBeenCalledExactlyOnceWith({ account_id: 22, check_identity: "test-22" });
  await user.click(screen.getByRole("button", { name: /修改选择/ }));
  const edit = within(screen.getByRole("dialog"));
  await user.click(edit.getByRole("button", { name: "清空已选" }));
  expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  await user.keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "开始批量检测 (2)" })).toBeEnabled();
  api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ accounts: [grouped[3]] }));
  await user.click(screen.getByRole("button", { name: "同步账号" }));
  expect(screen.getByLabelText("账号")).toHaveValue("44");
  expect(api.listCheckModels).toHaveBeenLastCalledWith({ account_id: 44, check_identity: "test-44" });
  expect(api.runIntelligenceCheck).not.toHaveBeenCalled();
});

it("refills one free slot on success or failure and keeps out-of-order replies matched to their accounts", async () => {
  const { api, user, picker } = await openPicker();
  const pending = grouped.map(() => Promise.withResolvers<IntelligenceCheckResult>());
  for (const check of pending) api.runIntelligenceCheck.mockReturnValueOnce(check.promise);
  await user.click(picker.getByRole("checkbox", { name: "全选筛选结果 (4)" }));
  await user.click(picker.getByRole("button", { name: "确认选择" }));
  const concurrency = screen.getByLabelText("并发数");
  await user.selectOptions(concurrency, "2");
  await user.click(screen.getByRole("button", { name: "开始批量检测 (4)" }));
  expect(concurrency).toBeDisabled();
  expect(api.runIntelligenceCheck.mock.calls.map(([req]) => req.account_id)).toEqual([14, 22]);
  expect(screen.getByText("检测中 2 · 等待 2")).toBeInTheDocument();
  await act(async () => pending[1].resolve({ ...response, text: "第二个账号的回复" }));
  expect(api.runIntelligenceCheck.mock.calls.map(([req]) => req.account_id)).toEqual([14, 22, 33]);
  expect(screen.getByText("检测中 2 · 等待 1")).toBeInTheDocument();
  const comparison = within(screen.getByRole("group", { name: "并排对比检测结果" }));
  expect(comparison.getByRole("region", { name: /#14 / })).toHaveTextContent("正在生成动画");
  expect(comparison.getByRole("region", { name: /#22 / })).toHaveTextContent("第二个账号的回复");
  expect(comparison.getByRole("region", { name: /#44 / })).toHaveTextContent("等待中");
  await user.click(screen.getByRole("button", { name: "逐个查看" }));
  const reviews = screen.getByLabelText("查看账号结果");
  expect(within(reviews).getByRole("option", { name: /检测中 · #14/ })).toBeInTheDocument();
  await user.selectOptions(reviews, "1");
  expect(screen.getByText("第二个账号的回复")).toBeInTheDocument();
  await act(async () => pending[2].reject(new Error("第三个账号失败")));
  expect(api.runIntelligenceCheck.mock.calls.map(([req]) => req.account_id)).toEqual([14, 22, 33, 44]);
  await act(async () => {
    pending[3].resolve({ ...response, text: "第四个账号的回复" });
    pending[0].resolve(response);
  });
  expect(screen.getByText("已完成 4 / 4")).toBeInTheDocument();
  expect(screen.getByText("第二个账号的回复")).toBeInTheDocument();
  await user.selectOptions(reviews, "2");
  expect(screen.getByRole("alert")).toHaveTextContent(/#33.*第三个账号失败/);
  await user.selectOptions(reviews, "0");
  expect(screen.getByRole("img", { name: /鹈鹕/ })).toBeInTheDocument();
  expect(concurrency).toBeEnabled();
});

it("cancels all active slots and skips queued accounts without dropping completed results", async () => {
  const { api, user, picker } = await openPicker();
  const second = Promise.withResolvers<null>();
  const third = Promise.withResolvers<null>();
  api.runIntelligenceCheck.mockResolvedValueOnce(response).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
  api.cancelIntelligenceCheck.mockImplementation(async () => { second.resolve(null); return { ok: true }; });
  await user.click(picker.getByRole("checkbox", { name: "全选筛选结果 (4)" }));
  await user.click(picker.getByRole("button", { name: "确认选择" }));
  await user.selectOptions(screen.getByLabelText("并发数"), "2");
  await user.click(screen.getByRole("button", { name: "开始批量检测 (4)" }));
  expect(await screen.findByText("检测中 2 · 等待 1")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "取消检测" }));
  expect(screen.getByRole("button", { name: "正在取消…" })).toBeDisabled();
  await act(async () => third.resolve(null));
  expect(screen.getByText("已完成 1 / 4")).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "批量检测进度" })).toHaveTextContent("已取消");
  expect(api.runIntelligenceCheck).toHaveBeenCalledTimes(3);
  expect(screen.getByRole("img", { name: /鹈鹕/ })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "逐个查看" }));
  await user.click(screen.getByRole("button", { name: "下一个账号" }));
  expect(screen.getByText("已取消检测")).toBeInTheDocument();
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
});

it("shows all animations side by side, isolates unsafe text and shares manual tags with the detailed review and picker", async () => {
  const { api, user, picker } = await openPicker();
  const other = { ...response, text: text.replace("海岸骑行", "第二份动画") };
  const unsafe = '<svg onload="bad()"><script>bad()</script></svg>';
  api.runIntelligenceCheck.mockResolvedValueOnce(response).mockResolvedValueOnce(other)
    .mockResolvedValueOnce({ ...response, text: unsafe }).mockRejectedValueOnce(new Error("账号限流"));
  await user.click(picker.getByRole("checkbox", { name: "全选筛选结果 (4)" }));
  await user.click(picker.getByRole("button", { name: "确认选择" }));
  await user.click(screen.getByRole("button", { name: "开始批量检测 (4)" }));
  await screen.findByText("已完成 4 / 4");
  const grid = within(screen.getByRole("group", { name: "并排对比检测结果" }));
  expect(grid.getAllByRole("img").map((image) => image.getAttribute("alt"))).toEqual([
    expect.stringContaining("#14"), expect.stringContaining("#22"),
  ]);
  expect(grid.getByRole("region", { name: /#33 / })).toHaveTextContent(unsafe);
  expect(grid.getByRole("region", { name: /#44 / })).toHaveTextContent("账号限流");
  expect(document.querySelector(".check-comparison script, .check-comparison [onload]")).toBeNull();
  expect(grid.queryByRole("button", { pressed: true })).not.toBeInTheDocument();
  await user.click(grid.getByRole("button", { name: "标记账号 #22 为降智" }));
  expect(grid.getByRole("button", { name: "移除账号 #22 的降智标签" })).toHaveAttribute("aria-pressed", "true");
  await user.click(grid.getByRole("button", { name: "查看账号 #22 详情" }));
  expect(screen.getByRole("img", { name: /#22/ })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "模型原文" }));
  expect(document.querySelector("pre")?.textContent).toBe(other.text);
  await user.click(screen.getByRole("button", { name: "并排对比" }));
  expect(screen.getAllByRole("img")).toHaveLength(2);
  await user.click(screen.getByRole("button", { name: /修改选择/ }));
  const edit = within(screen.getByRole("dialog"));
  await user.click(edit.getByLabelText("仅看降智"));
  expect(edit.getByRole("checkbox", { name: /账号 #22/ })).toBeChecked();
  expect(edit.queryByRole("checkbox", { name: /账号 #14/ })).not.toBeInTheDocument();
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "移除账号 #22 的降智标签" }));
  expect(screen.getByRole("button", { name: "标记账号 #22 为降智" })).toHaveAttribute("aria-pressed", "false");
  expect(api.runIntelligenceCheck).toHaveBeenCalledTimes(4);
});

it("persists only the tag across restarts, scopes identical IDs by relay, and allows removal without retesting", async () => {
  const user = userEvent.setup();
  async function open(base_url: string) {
    const { api } = createMockApi({ config: makeConfig({ base_url }) });
    api.syncRemoteOpenAIAccounts.mockResolvedValue(makeSyncSnapshot({ base_url, accounts }));
    api.listCheckModels.mockResolvedValue(["gpt-5.4"]);
    api.runIntelligenceCheck.mockResolvedValue(response);
    const { unmount } = render(<App api={api} initialView="check" />);
    await screen.findByRole("option", { name: /chosen@example.com/ });
    await user.selectOptions(screen.getByLabelText("账号"), "22");
    return { api, unmount };
  }
  const first = await open("https://relay.example/team-a/");
  await user.click(screen.getByRole("button", { name: "开始检测" }));
  await user.click(await screen.findByRole("button", { name: "标记账号 #22 为降智" }));
  first.unmount();
  expect(JSON.stringify(window.localStorage)).not.toMatch(/chosen@example|viewBox|sk-live-secret/);
  const other = await open("https://relay.example/team-b");
  expect(screen.queryByRole("button", { name: "移除所选账号的降智标签" })).not.toBeInTheDocument();
  other.unmount();
  const restored = await open("https://relay.example/team-a");
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "移除所选账号的降智标签" }));
  expect(restored.api.runIntelligenceCheck).not.toHaveBeenCalled();
  restored.unmount();
  await open("https://relay.example/team-a");
  expect(screen.queryByRole("option", { name: /chosen@example.com.*降智/ })).not.toBeInTheDocument();
});

it("does not report a saved tag if storage rejects the write", async () => {
  const { api, user, picker } = await openPicker();
  api.runIntelligenceCheck.mockResolvedValue(response);
  await user.click(picker.getByRole("checkbox", { name: /账号 #14/ }));
  await user.click(picker.getByRole("button", { name: "确认选择" }));
  await user.click(screen.getByRole("button", { name: "开始检测" }));
  const tag = await screen.findByRole("button", { name: "标记账号 #14 为降智" });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  await user.click(tag);
  expect(screen.getByText(/无法在本机保存降智标签/)).toBeInTheDocument();
  expect(tag).toHaveAttribute("aria-pressed", "false");
});

it("requires a saved connection before loading accounts", async () => {
  const user = userEvent.setup();
  const { api } = createMockApi({ config: makeConfig({ api_key: "" }) });
  render(<App api={api} initialView="check" />);
  await user.click(await screen.findByRole("button", { name: "打开连接与策略" }));
  await waitFor(() => expect(screen.getByLabelText("Sub2API 地址")).toBeInTheDocument());
  expect(api.syncRemoteOpenAIAccounts).not.toHaveBeenCalled();
  expect(api.runIntelligenceCheck).not.toHaveBeenCalled();
});

it("previews inline CSS animation with local paint references without rewriting the raw reply", () => {
  const css = '<svg viewBox="0 0 800 600"><style>@keyframes spin { to { transform:rotate(360deg) } }' +
    'circle { animation:spin 1s linear infinite; fill:url(#paint) }</style><circle r="20"/></svg>';
  const preview = getSvgPreview(css);
  expect(decodeURIComponent(preview.src)).toContain(css.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"'));
  expect(preview.notice).toBe("");
  expect(getSvgPreview('<svg viewBox="0 0 400 300"></svg>').notice).toMatch(/viewBox/);
});

it.each([
  "没有生成动画", "<svg><g></svg>", '<svg><image href="https://example.org/x"/></svg>',
  '<svg><foreignObject><p>bad</p></foreignObject></svg>', '<svg><style>@import "file:///x"</style></svg>',
  '<svg><path fill="url(https://example.org/x)"/></svg>', '<svg><path onmouseover="run()"/></svg>',
])("keeps unsafe or malformed responses out of preview: %s", (answer) => {
  expect(getSvgPreview(answer)).toMatchObject({ src: "", notice: expect.stringContaining("原文") });
});
