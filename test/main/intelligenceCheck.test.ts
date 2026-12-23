import { type Dispatcher, getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { beforeEach, expect, it } from "vitest";
import { runIntelligenceCheck } from "../../src/main/intelligenceCheck";
import { Sub2APIClient } from "../../src/main/sub2apiClient";
import { config, email } from "./fixtures";

const account = { id: 42, name: "Selected", email };
const payload = { account_id: 42, check_identity: "local-only", model: "gpt-5.4", reasoning_effort: "xhigh" } as const;
const endpoint = { path: "/backend-api/codex/responses", method: "POST" };
const signal = new AbortController().signal;
let agent: MockAgent;

beforeEach(() => {
  const prior = getGlobalDispatcher();
  agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  return async () => {
    setGlobalDispatcher(prior);
    await agent.close();
  };
});

const client = new Sub2APIClient(config, { transport: {
  async request({ headers, url, method }) {
    expect(method).toBe("GET");
    expect(url.href).toBe("https://sub2api.example/api/v1/admin/accounts/data?ids=42&include_proxies=false");
    expect(headers).toEqual({ "x-api-key": config.api_key });
    const credentials = { email, access_token: "single-session", chatgpt_account_id: "workspace", refresh_token: "private" };
    const data = { accounts: [{ name: account.name, platform: "openai", type: "oauth", credentials }] };
    return { statusCode: 200, body: JSON.stringify({ code: 0, data }) };
  },
} });

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });

// Drive undici's real response Readable one chunk per read, deliberately withholding EOF.
function openStream(...chunks: Buffer[]) {
  let released = false;
  agent.dispatch = (_, handler) => {
    const controller: Dispatcher.DispatchController = {
      get aborted() { return released; },
      paused: false, reason: null,
      abort() { released = true; },
      pause() {},
      resume() {
        const chunk = chunks.shift();
        if (chunk) queueMicrotask(() => handler.onResponseData?.(controller, chunk));
      },
    };
    handler.onRequestStart?.(controller, null);
    handler.onResponseStart?.(controller, 200, {});
    return true;
  };
  return () => released;
}

it("sends only the chosen OAuth session and fixed user prompt and returns final assistant text exactly once", async () => {
  const text = '这是动画：\n```svg\n<svg viewBox="0 0 800 600"></svg>\n```\n';
  const response = {
    model: "gpt-5.4-snapshot", reasoning: { effort: "high" },
    output: [
      { type: "reasoning", content: [{ type: "output_text", text: "private reasoning" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    ],
  };
  const events = [
    { type: "response.output_text.delta", delta: text },
    { type: "response.completed", response },
  ].map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join("");
  let sent: unknown;
  agent.get("https://chatgpt.com").intercept({
    ...endpoint,
    headers: (headers) => headers.authorization === "Bearer single-session" &&
      headers["chatgpt-account-id"] === "workspace" && !headers["x-api-key"],
  }).reply(200, ({ body }) => {
    sent = JSON.parse(String(body));
    return `: heartbeat\r\n\r\n${events}data: [DONE]\r\n\r\n`;
  });
  expect(await runIntelligenceCheck(client, account, payload, signal)).toEqual({
    model: "gpt-5.4-snapshot", reasoning_effort: "high", incomplete: false, text,
  });
  expect(sent).toEqual({
    model: payload.model, store: false, stream: true, reasoning: { effort: "xhigh" }, instructions: "",
    input: [{ role: "user", content: [{ type: "input_text", text: '生成一段鹈鹕骑自行车的 SVG 动画，使用 viewBox="0 0 800 600"，动画需无缝循环。使用 SMIL 或 CSS 实现动画，不使用 JavaScript，不引用外部资源。' }] }],
  });
});

it.each(["response.done", "response.completed", "response.incomplete"])(
  "decodes split UTF-8 and multiline CRLF data, then releases an open stream at %s", async (type) => {
    const bytes = Buffer.from(`: heartbeat\r\n\r\nevent: ${type}\r\ndata: {"type":"${type}",\r\n` +
      `data: "response":${JSON.stringify({ output: [message("鹈鹕")] })}}\r\n\r\n`);
    const split = bytes.indexOf("鹈") + 1;
    const released = openStream(bytes.subarray(0, split), bytes.subarray(split, -1), bytes.subarray(-1));
    expect(await runIntelligenceCheck(client, account, payload, signal)).toMatchObject({
      text: "鹈鹕", incomplete: type === "response.incomplete",
    });
    expect(released()).toBe(true);
  },
);

it("recovers from a bare error when response.done supplies a successful terminal", async () => {
  agent.get("https://chatgpt.com").intercept(endpoint).reply(200,
    frame({ type: "error", message: "private" }) +
    frame({ type: "response.done", response: { status: "completed", output: [message("recovered")] } }));
  expect(await runIntelligenceCheck(client, account, payload, signal)).toMatchObject({ text: "recovered", incomplete: false });
});

it("stops at an explicit failure even if a success follows on an open stream", async () => {
  const released = openStream(Buffer.from(
    frame({ type: "response.failed", message: "private" }) +
    frame({ type: "response.completed", response: { output: [message("not valid")] } })));
  const result = runIntelligenceCheck(client, account, payload, signal);
  await expect(result).rejects.toThrow(/生成失败/);
  await expect(result).rejects.not.toThrow(/private/);
  expect(released()).toBe(true);
});

it("recovers indexed assistant messages and refusals when the terminal omits output", async () => {
  const refusal = { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "无法生成" }] };
  agent.get("https://chatgpt.com").intercept(endpoint).reply(200, [
    { type: "response.output_text.delta", delta: "do not duplicate" },
    { type: "response.output_item.done", output_index: 10, item: refusal },
    { type: "response.output_item.done", output_index: 0, item: { ...message("private"), type: "reasoning" } },
    { type: "response.output_item.done", output_index: 1, item: { ...message("private"), role: "user" } },
    { type: "response.output_item.done", output_index: 2, item: message("answer") },
    { type: "response.output_item.done", output_index: 2, item: message("answer") },
    { type: "response.done", response: { status: "incomplete" } },
  ].map(frame).join(""));
  expect(await runIntelligenceCheck(client, account, payload, signal)).toMatchObject({
    text: "answer\n无法生成", incomplete: true,
  });
});

it("merges partial terminal output by index, preferring final text and retaining omitted items", async () => {
  agent.get("https://chatgpt.com").intercept(endpoint).reply(200, [
    { type: "response.output_item.done", output_index: 0, item: message("draft") },
    { type: "response.output_item.done", output_index: 1, item: message("second") },
    { type: "response.output_item.done", output_index: 2, item: message("third") },
    { type: "response.completed", response: { output: [message("first"), { ...message(""), content: [] }] } },
  ].map(frame).join(""));
  expect(await runIntelligenceCheck(client, account, payload, signal)).toMatchObject({ text: "first\nsecond\nthird" });
});

it.each([
  { first: { ...message("private"), type: "reasoning", id: "rs_0" }, streamed: "answer", expected: "answer" },
  { first: { ...message("answer"), id: "msg_0" }, streamed: "draft", expected: "answer\nanswer" },
])("matches a compact terminal snapshot by ID when it omits $first.id", async ({ first, streamed, expected }) => {
  agent.get("https://chatgpt.com").intercept(endpoint).reply(200, [
    { type: "response.output_item.done", output_index: 0, item: first },
    { type: "response.output_item.done", output_index: 1, item: { ...message(streamed), id: "msg_1" } },
    { type: "response.completed", response: { output: [{ ...message("answer"), id: "msg_1" }] } },
  ].map(frame).join(""));
  expect(await runIntelligenceCheck(client, account, payload, signal)).toMatchObject({ text: expected });
});

it("preserves partial streamed text for review only when the server explicitly reports an incomplete result", async () => {
  const body = 'data: {"type":"response.output_text.delta","delta":"<svg"}\n\n' +
    'data: {"type":"response.output_text.delta","delta":" viewBox"}\n\n';
  const api = agent.get("https://chatgpt.com");
  api.intercept(endpoint).reply(200, body + 'data: {"type":"response.incomplete","response":{}}\n\n');
  api.intercept(endpoint).reply(200, body);
  expect(await runIntelligenceCheck(client, account, payload, signal)).toMatchObject({ text: "<svg viewBox", incomplete: true });
  await expect(runIntelligenceCheck(client, account, payload, signal)).rejects.toThrow(/结束事件/);
});

it("keeps a non-SVG answer available for manual review", async () => {
  agent.get("https://chatgpt.com").intercept(endpoint).reply(200, " \n" + JSON.stringify({
    output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "无法生成" }] }],
  }, null, 2));
  expect(await runIntelligenceCheck(client, account, payload, signal)).toMatchObject({ text: "无法生成" });
});

it.each([
  [401, "private", /重新登录/], [429, "private", /额度/], [307, "private", /HTTP 307/],
  [200, 'data: {"type":"response.failed","message":"private"}\n\n', /生成失败/],
  [200, 'data: {"type":"error","message":"private"}\n\n', /生成失败/],
  [200, frame({ type: "response.done", response: { status: "failed", error: { message: "private" } } }), /生成失败/],
  [200, frame({ type: "response.output_item.done", output_index: 0, item: message("private") }) + "data: [DONE]\n\n", /结束事件/],
  [200, frame({ type: "response.completed", response: "private" }), /格式无效/],
  [200, "data: private\n\n", /格式无效/], [200, '{"output":[]}', /未返回/],
] as const)("does not forward upstream details on HTTP %i: %s", async (status, body, message) => {
  agent.get("https://chatgpt.com").intercept(endpoint).reply(status, body);
  const result = runIntelligenceCheck(client, account, payload, signal);
  await expect(result).rejects.toThrow(message);
  await expect(result).rejects.not.toThrow(/private/);
});
