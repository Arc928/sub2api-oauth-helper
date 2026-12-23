import { request } from "undici";
import { isPlainObject } from "../shared/backupInspect";
import {
  INTELLIGENCE_CHECK_PROMPT, type IntelligenceCheckRequest, type IntelligenceCheckResult,
} from "../shared/intelligenceCheck";
import type { RemoteAccountView } from "../shared/remoteSync";
import { Sub2APIError, type Sub2APIClient } from "./sub2apiClient";

function assistantText(item: Record<string, unknown>): string {
  if (item.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) return "";
  const parts: string[] = [];
  for (const part of item.content) {
    if (!isPlainObject(part)) continue;
    if (part.type === "output_text" && typeof part.text === "string") parts.push(part.text);
    if (part.type === "refusal" && typeof part.refusal === "string") parts.push(part.refusal);
  }
  return parts.join("\n");
}

async function readOutput(body: AsyncIterable<Uint8Array>): Promise<IntelligenceCheckResult> {
  const invalid = () => new Sub2APIError("OpenAI 返回的数据格式无效，请重新检测。");
  const failed = () => new Sub2APIError("OpenAI 生成失败，请检查账号、模型和思考程度。");
  const messages = new Map<number, string>();
  const itemIndices = new Map<string, number>();
  let deltas = "";
  let sawError = false;

  function parse(data: string) {
    let value: unknown;
    try { value = JSON.parse(data); } catch { throw invalid(); }
    if (!isPlainObject(value)) throw invalid();
    return value;
  }

  function missingTerminal(): never {
    if (sawError) throw failed();
    throw new Sub2APIError("未收到 OpenAI 的结束事件，检测结果可能不完整，请重试。");
  }

  function record(item: unknown, index: number) {
    if (!isPlainObject(item)) return;
    // A compact terminal snapshot can omit earlier items, shifting array positions.
    if (typeof item.id === "string" && item.id) {
      const known = itemIndices.get(item.id);
      if (known === undefined) itemIndices.set(item.id, index);
      else index = known;
    }
    const text = assistantText(item);
    if (text) messages.set(index, text);
  }

  function finish(response: unknown, incomplete = false): IntelligenceCheckResult {
    if (!isPlainObject(response)) throw invalid();
    if (response.error || response.status === "failed") throw failed();
    // The terminal snapshot supersedes streamed items only at the indices it supplies.
    if (Array.isArray(response.output)) response.output.forEach(record);
    const text = [...messages.keys()].sort((a, b) => a - b).map((index) => messages.get(index)).join("\n") || deltas;
    if (!text.trim()) throw new Sub2APIError("模型未返回可审查的文本。");
    return {
      text,
      model: typeof response.model === "string" ? response.model : null,
      reasoning_effort: isPlainObject(response.reasoning) && typeof response.reasoning.effort === "string"
        ? response.reasoning.effort : null,
      incomplete: incomplete || response.status === "incomplete",
    };
  }

  function readFrame(frame: string) {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n");
    if (!data) return;
    if (data === "[DONE]") return missingTerminal();
    const event = parse(data);
    switch (event.type) {
      case "error":
        // A subsequent successful response can recover from a bare error event.
        sawError = true;
        break;
      case "response.failed":
        throw failed();
      case "response.output_text.delta":
        if (typeof event.delta === "string") deltas += event.delta;
        break;
      case "response.output_item.done": {
        const index = event.output_index;
        if (typeof index === "number" && Number.isSafeInteger(index) && index >= 0) record(event.item, index);
        break;
      }
      case "response.done":
      case "response.completed":
      case "response.incomplete":
        return finish(event.response, event.type === "response.incomplete");
    }
  }

  const decoder = new TextDecoder();
  const boundary = /\r?\n\r?\n/g;
  let buffer = "";
  let json: boolean | undefined;
  // Returning from for-await destroys undici's Readable even if the peer keeps it open.
  for await (const chunk of body) {
    // A CRLF separator can straddle chunks; don't rescan the rest of an unfinished frame.
    boundary.lastIndex = Math.max(0, buffer.length - 3);
    buffer += decoder.decode(chunk, { stream: true });
    if (json === undefined) {
      buffer = buffer.trimStart();
      if (!buffer) continue;
      json = buffer.startsWith("{");
    }
    if (json) continue;
    let start = 0;
    let match;
    while ((match = boundary.exec(buffer))) {
      const result = readFrame(buffer.slice(start, match.index));
      if (result) return result;
      start = boundary.lastIndex;
    }
    if (start) buffer = buffer.slice(start);
  }
  buffer += decoder.decode();
  if (json) return finish(parse(buffer));
  return readFrame(buffer) ?? missingTerminal();
}

export async function runIntelligenceCheck(
  client: Sub2APIClient, account: RemoteAccountView, payload: IntelligenceCheckRequest, signal: AbortSignal,
): Promise<IntelligenceCheckResult> {
  const { accessToken, chatgptAccountId } = await client.getCheckSession(account, signal);
  signal.throwIfAborted();
  // This is deliberately not the relay's connectivity test: that endpoint uses
  // its own text and does not forward a reasoning effort for OpenAI OAuth.
  const headers: Record<string, string> = {
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
    accept: "text/event-stream",
    "openai-beta": "responses=experimental",
  };
  if (chatgptAccountId) headers["chatgpt-account-id"] = chatgptAccountId;
  try {
    const { statusCode, body } = await request("https://chatgpt.com/backend-api/codex/responses", {
      method: "POST", headers, signal, idempotent: false,
      body: JSON.stringify({
        model: payload.model, reasoning: { effort: payload.reasoning_effort }, store: false, stream: true,
        instructions: "", input: [{ role: "user", content: [{ type: "input_text", text: INTELLIGENCE_CHECK_PROMPT }] }],
      }),
    });
    if (statusCode !== 200) {
      await body.dump();
      const message = statusCode === 401 ? "账号授权已失效，请在中转站刷新授权或重新登录。"
        : statusCode === 403 ? "所选账号或当前网络无权使用此模型。"
        : statusCode === 429 ? "账号额度不足或请求受限，请稍后再试。"
        : "请检查模型和思考程度是否受支持。";
      throw new Sub2APIError(`OpenAI 请求失败（HTTP ${statusCode}）：${message}`, statusCode);
    }
    return await readOutput(body);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Sub2APIError) throw error;
    throw new Sub2APIError("本机请求 OpenAI 失败，请检查网络连接。");
  }
}
