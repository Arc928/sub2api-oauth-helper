import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "@renderer/App";
import { parseGroupIdsRaw } from "@renderer/lib/config";
import { createMockApi, makeConfig } from "./helpers/mockApi";

describe("SettingsView (Connection & Policy) contracts", () => {
  it("renders balanced 2x2 switches grid with headless_login defaulting to true, emits in updateConfig, and tracks unsaved changes", async () => {
    const css = readFileSync(
      resolve(process.cwd(), "src/renderer/src/styles/app.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.switches-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    );

    const user = userEvent.setup();
    const legacyCfg = makeConfig();
    // Simulate legacy config missing headless_login field
    delete (legacyCfg as Partial<typeof legacyCfg>).headless_login;
    const { api } = createMockApi({ config: legacyCfg });

    render(<App api={api} initialView="settings" />);

    const switchesGrid = await screen.findByTestId("switches-grid");
    expect(switchesGrid.querySelectorAll(".switch-card")).toHaveLength(4);

    const headlessToggle = screen.getByTestId("cfg-headless-login");
    expect(headlessToggle).toBeChecked();
    expect(screen.queryByTestId("nav-settings-unsaved-dot")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-unsaved-banner")).not.toBeInTheDocument();

    // Toggling off marks unsaved in sidebar + banner
    await user.click(headlessToggle);
    expect(headlessToggle).not.toBeChecked();
    expect(screen.getByTestId("nav-settings-unsaved-dot")).toBeInTheDocument();
    expect(screen.getByTestId("settings-unsaved-banner")).toBeInTheDocument();

    // Saving emits headless_login: false and clears unsaved indicator
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => {
      expect(api.updateConfig).toHaveBeenCalledWith(
        expect.objectContaining({ headless_login: false }),
      );
    });
    expect(screen.queryByTestId("nav-settings-unsaved-dot")).not.toBeInTheDocument();
    expect(screen.getByTestId("cfg-msg")).toHaveTextContent("配置已保存");
  });

  it("displays per-resource connection test results below controls with individual retry buttons and syncs group chips", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi();
    api.testSub2APIConnection
      .mockResolvedValueOnce({
        ok: false,
        resources: {
          groups: {
            ok: true,
            items: [
              { id: 1, name: "Default", platform: "openai" },
              { id: 3, name: "Plus", platform: "openai" },
            ],
            count: 2,
            complete: true,
          },
          proxies: { ok: false, error: "代理接口超时", complete: false, count: 0 },
          openai_accounts: { ok: true, items: [], count: 0, complete: true },
        },
        groups: [
          { id: 1, name: "Default", platform: "openai" },
          { id: 3, name: "Plus", platform: "openai" },
        ],
        openai_accounts: [],
      })
      .mockResolvedValueOnce({
        ok: true,
        resources: {
          proxies: {
            ok: true,
            items: [{ id: 9, name: "US-1" }],
            count: 1,
            complete: true,
          },
        },
        proxies: [{ id: 9, name: "US-1" }],
      });

    render(<App api={api} initialView="settings" />);

    await user.click(await screen.findByRole("button", { name: /测试连接并加载分组/ }));

    const resultsEl = await screen.findByTestId("connection-results");
    const actionsRow = screen.getByTestId("config-actions-row");
    // Connection results follow controls in DOM order
    expect(
      actionsRow.compareDocumentPosition(resultsEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(screen.getByTestId("conn-status-pill")).toHaveTextContent("部分异常");
    expect(resultsEl).toHaveTextContent("分组");
    expect(resultsEl).toHaveTextContent("2 项 · 已完整加载");
    expect(resultsEl).toHaveTextContent("代理接口超时");
    expect(api.updateConfig).not.toHaveBeenCalled();

    // Retry only failed resource
    await user.click(screen.getByRole("button", { name: /重试代理/ }));
    await waitFor(() => {
      expect(api.testSub2APIConnection).toHaveBeenLastCalledWith(
        expect.objectContaining({ resources: ["proxies"] }),
      );
    });
    expect(screen.getByTestId("conn-status-pill")).toHaveTextContent("已连接");

    // Toggle group chip #3 -> updates manual input & unsaved state
    await user.click(screen.getByLabelText(/#3 Plus/));
    expect(screen.getByLabelText("手动填分组 ID（逗号分隔）")).toHaveValue("1,3");
    expect(screen.getByTestId("nav-settings-unsaved-dot")).toBeInTheDocument();
  });

  it("jumps directly to backup view with config export scope when clicking 导入 / 导出配置", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi();

    render(<App api={api} initialView="settings" />);

    await user.click(await screen.findByRole("button", { name: /导入 \/ 导出配置/ }));
    expect(await screen.findByLabelText("导出范围")).toHaveValue("config");
  });

  it("strictly parses group IDs, allows clearing numeric inputs cleanly, validates on save, and falls back to resources.<key>.items", async () => {
    expect(parseGroupIdsRaw("2, 1, 2, 1.5, 1abc, 0, -4, 7")).toEqual([2, 1, 7]);
    expect(parseGroupIdsRaw("1.5 1abc foo")).toEqual([]);

    const user = userEvent.setup();
    const { api } = createMockApi();
    // Omit top-level groups/proxies/openai_accounts to verify resources.<key>.items fallback
    api.testSub2APIConnection.mockResolvedValueOnce({
      ok: true,
      resources: {
        groups: {
          ok: true,
          items: [{ id: 12, name: "FallbackGroup", platform: "openai" }],
          count: 1,
          complete: true,
        },
        proxies: {
          ok: true,
          items: [{ id: 5, name: "FallbackProxy" }],
          count: 1,
          complete: true,
        },
        openai_accounts: {
          ok: true,
          items: [{ id: 44, name: "Acct44", email: "a44@example.com" }],
          count: 1,
          complete: true,
        },
      },
    });

    render(<App api={api} initialView="settings" />);

    const concInput = await screen.findByLabelText("默认并发 (新建账号)");
    expect(concInput).toHaveValue("3");

    // Clearing the field stays "" without snapping to "0" and marks unsaved
    await user.clear(concInput);
    expect(concInput).toHaveValue("");
    expect(screen.getByTestId("nav-settings-unsaved-dot")).toBeInTheDocument();

    // Attempting to save empty concurrency shows Chinese validation error
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    expect(screen.getByTestId("cfg-msg")).toHaveTextContent("默认并发必须为 0 到 1000 之间的整数。");
    expect(api.updateConfig).not.toHaveBeenCalled();

    // Entering valid integer saves cleanly
    await user.type(concInput, "8");
    await user.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => {
      expect(api.updateConfig).toHaveBeenCalledWith(
        expect.objectContaining({ default_concurrency: 8 }),
      );
    });

    // Connection test populates groups & proxies from resources.<key>.items fallback
    await user.click(screen.getByRole("button", { name: /测试连接并加载分组/ }));
    expect(await screen.findByText(/#12 FallbackGroup/)).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /#5 FallbackProxy/ })).toBeInTheDocument();
  });
});
