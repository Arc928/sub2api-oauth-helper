import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "@renderer/App";
import { createMockApi } from "./helpers/mockApi";

describe("AccountEntryView (Single & Batch Entry) contracts", () => {
  it("submits single account creation with optional parameters and resets form on success", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi();

    render(<App api={api} initialView="entry" />);

    const emailInput = await screen.findByLabelText(/OpenAI 邮箱/);
    const pwdInput = screen.getByLabelText(/登录密码/);
    const totpInput = screen.getByLabelText(/2FA 密钥/);
    const modeSelect = screen.getByLabelText("写入模式");
    const targetInput = screen.getByLabelText("目标 Sub2API 账号 ID");

    await user.type(emailInput, "alice@example.com");
    await user.type(pwdInput, "SecretPwd123");
    await user.type(totpInput, "JBSWY3DPEHPK3PXP");
    await user.selectOptions(modeSelect, "reauth");
    await user.type(targetInput, "73");

    // Toggle password visibility
    expect(pwdInput).toHaveAttribute("type", "password");
    await user.click(screen.getByRole("button", { name: "显示" }));
    expect(pwdInput).toHaveAttribute("type", "text");

    await user.click(screen.getByRole("button", { name: /添加到本地队列/ }));

    await waitFor(() => {
      expect(api.createAccount).toHaveBeenCalledWith({
        email: "alice@example.com",
        password: "SecretPwd123",
        totp_secret: "JBSWY3DPEHPK3PXP",
        mode: "reauth",
        target_account_id: 73,
        display_name: "",
        sub2api_proxy_id: null,
        browser_proxy: "",
      });
    });

    expect(emailInput).toHaveValue("");
    expect(pwdInput).toHaveValue("");
    expect(screen.getByText("已添加到本地队列")).toBeInTheDocument();
  });

  it("tracks batch non-empty line count, renders structured preview (valid/errors/duplicates/skipped), and imports valid rows", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi();

    api.previewBatchAccounts.mockResolvedValueOnce({
      valid: [
        { line: 1, email: "ok1@example.com" },
        { line: 2, email: "ok2@example.com" },
      ],
      errors: [{ line: 3, email: "bad", reason: "缺少密码字段" }],
      duplicates: [
        { line: 4, email: "dup-local@example.com", existing: true, in_batch: false },
        { line: 5, email: "ok1@example.com", existing: false, in_batch: true },
      ],
      skipped: [{ line: 6, reason: "空行已忽略" }],
    });
    api.batchCreateAccounts.mockResolvedValueOnce({ count: 2, accounts: [] });

    render(<App api={api} initialView="entry" />);

    await user.click(await screen.findByRole("tab", { name: "批量粘贴" }));
    expect(screen.getByTestId("batch-line-count")).toHaveTextContent("0 行");

    const textarea = screen.getByLabelText("批量账号文本");
    const sampleText = [
      "# comment ignored",
      "ok1@example.com----Pass1----JBSWY3DPEHPK3PXP",
      "ok2@example.com----Pass2",
      "bad-line",
    ].join("\n");
    await user.type(textarea, sampleText);

    expect(screen.getByTestId("batch-line-count")).toHaveTextContent("3 行");

    await user.selectOptions(screen.getByLabelText("批量写入模式"), "create");
    await user.click(screen.getByRole("button", { name: "预览批量导入" }));

    await waitFor(() => {
      expect(api.previewBatchAccounts).toHaveBeenCalledWith({
        text: sampleText,
        mode: "create",
        sub2api_proxy_id: null,
      });
    });

    const previewBox = await screen.findByTestId("batch-preview");
    expect(screen.getByTestId("batch-msg")).toHaveTextContent(
      "有效 2 行 · 错误 1 行 · 略过 1 行 · 重复 2 行",
    );
    expect(previewBox).toHaveTextContent("缺少密码字段");
    expect(previewBox).toHaveTextContent("已存在于本地");
    expect(previewBox).toHaveTextContent("批次内重复");
    expect(previewBox).toHaveTextContent("空行已忽略");

    // Click import valid rows
    await user.click(screen.getByRole("button", { name: /导入有效行/ }));

    await waitFor(() => {
      expect(api.batchCreateAccounts).toHaveBeenCalledWith({
        text: sampleText,
        mode: "create",
        sub2api_proxy_id: null,
        valid_only: true,
      });
    });

    expect(textarea).toHaveValue("");
    expect(screen.getByTestId("batch-line-count")).toHaveTextContent("0 行");
    expect(screen.queryByTestId("batch-preview")).not.toBeInTheDocument();
    expect(screen.getByTestId("batch-msg")).toHaveTextContent("已导入 2 个账号");
  });

  it("rejects non-positive-integer target_account_id values with an inline Chinese error", async () => {
    const user = userEvent.setup();
    const { api } = createMockApi();

    render(<App api={api} initialView="entry" />);

    const emailInput = await screen.findByLabelText(/OpenAI 邮箱/);
    const pwdInput = screen.getByLabelText(/登录密码/);
    const targetInput = screen.getByLabelText("目标 Sub2API 账号 ID");

    await user.type(emailInput, "bob@example.com");
    await user.type(pwdInput, "SecretPwd123");

    for (const badTarget of ["1.5", "12abc", "0", "-3"]) {
      await user.clear(targetInput);
      await user.type(targetInput, badTarget);
      await user.click(screen.getByRole("button", { name: /添加到本地队列/ }));

      expect(screen.getByRole("status")).toHaveTextContent("目标 Sub2API 账号 ID 必须为正整数。");
      expect(api.createAccount).not.toHaveBeenCalled();
    }
  });
});
