import { createHmac } from "node:crypto";
import type { BatchPreviewResponse, TotpInfo } from "../shared/types";
import { ValueError } from "./errors";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const delimiters = ["----", "|", "\t", ","];
const proxyPrefix = /^(?:https?|socks5h?|socks4):\/\//i;

function stripInvisible(text: string): string {
  return text.replace(/[\u200b\u200c\u200d\ufeff\r]/g, "").trim();
}

function decodeBase32(secret: string): Buffer {
  const padded = secret.padEnd(Math.ceil(secret.length / 8) * 8, "=");
  if (!/^[A-Z2-7]+=*$/.test(padded)) {
    throw new ValueError("2FA 密钥不是有效的 Base32 字符串");
  }
  const payload = padded.replace(/=+$/, "");
  if (![0, 1, 3, 4, 6].includes(padded.length - payload.length)) {
    throw new ValueError("2FA 密钥解析失败: Incorrect padding");
  }
  const output = Buffer.alloc(Math.floor(payload.length * 5 / 8));
  let bits = 0;
  let accumulator = 0;
  let index = 0;
  for (const char of payload) {
    accumulator = (accumulator << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output[index++] = (accumulator >> bits) & 255;
    }
  }
  return output;
}

export function normalizeTotpSecret(raw: string): string {
  let text = stripInvisible(raw);
  if (!text) return "";
  if (/^otpauth:\/\//i.test(text)) {
    let uri: URL;
    try {
      uri = new URL(text);
    } catch {
      throw new ValueError("otpauth URI 格式无效");
    }
    if (uri.host.toLowerCase() !== "totp" || uri.username || uri.password) {
      throw new ValueError("otpauth 仅支持 TOTP，无法使用 HOTP 或其他类型。");
    }
    for (const [key, expected] of [["algorithm", "SHA1"], ["digits", "6"], ["period", "30"]]) {
      const values = uri.searchParams.getAll(key);
      if (values.length && (values.length !== 1 || values[0].toUpperCase() !== expected)) {
        throw new ValueError("TOTP " + key + " 仅支持 " + expected + "。");
      }
    }
    const secret = uri.searchParams.get("secret");
    if (!secret?.trim()) throw new ValueError("otpauth URI 中缺少 secret 参数");
    text = secret;
  }
  const cleaned = stripInvisible(text).replace(/[\s-]+/g, "").toUpperCase();
  if (!cleaned) throw new ValueError("2FA 密钥为空");
  decodeBase32(cleaned);
  return cleaned;
}

export function generateTotp(raw: string, atTime = Date.now() / 1000): TotpInfo {
  const secret = normalizeTotpSecret(raw);
  if (!secret) throw new ValueError("未配置 2FA 密钥");
  const seconds = Math.floor(atTime);
  const period = 30;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(seconds / period)));
  const digest = createHmac("sha1", decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const code = ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
  return { code, remaining: period - seconds % period, period };
}

interface ParsedAccount {
  email: string;
  password: string;
  totp_secret: string;
  target_account_id: number | null;
  browser_proxy: string;
}

interface BatchPreview extends Omit<BatchPreviewResponse, "valid"> {
  valid: (ParsedAccount & { line: number })[];
}

export function emailKey(email: string): string {
  return email.toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
}

export function previewBatchAccounts(text: string, existingEmails?: Iterable<string>): BatchPreview {
  const preview: BatchPreview = { valid: [], errors: [], skipped: [], duplicates: [] };
  const existing = new Set(Array.from(existingEmails ?? [], emailKey));
  const seen = new Set<string>();
  for (const [index, raw] of text.replace(/\r\n/g, "\n").split("\n").entries()) {
    const line = index + 1;
    const stripped = stripInvisible(raw);
    if (!stripped || stripped.startsWith("#")) {
      preview.skipped.push({ line, reason: stripped ? "注释" : "空行" });
      continue;
    }
    const delimiter = delimiters.find((candidate) => raw.includes(candidate));
    const parts = delimiter ? raw.split(delimiter) : raw.trim().split(/\s+/);
    const email = stripInvisible(parts[0] ?? "");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      if (email.includes("@")) preview.errors.push({ line, reason: "邮箱格式无效" });
      else preview.skipped.push({ line, reason: "说明行" });
      continue;
    }
    try {
      const password = parts[1];
      if (!password) throw new ValueError("缺少密码");
      const totp_secret = normalizeTotpSecret(parts[2] ?? "");
      let target_account_id: number | null = null;
      let browser_proxy = "";
      for (const part of parts.slice(3)) {
        const extra = stripInvisible(part);
        if (!extra) continue;
        if (/^[0-9]+$/.test(extra)) {
          const id = Number(extra);
          if (!Number.isSafeInteger(id) || id < 1 || target_account_id !== null) {
            throw new ValueError("目标账号 ID 必须为正整数，且每行只能有一个");
          }
          target_account_id = id;
        } else if (proxyPrefix.test(extra)) {
          if (browser_proxy) throw new ValueError("每行只能有一个浏览器代理");
          browser_proxy = extra;
        } else {
          throw new ValueError("附加字段应为账号 ID 或 HTTP/SOCKS 代理地址");
        }
      }
      const key = emailKey(email);
      if (existing.has(key) || seen.has(key)) {
        preview.duplicates.push({ line, email, existing: existing.has(key), in_batch: seen.has(key) });
      }
      seen.add(key);
      preview.valid.push({ line, email, password, totp_secret, target_account_id, browser_proxy });
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      preview.errors.push({ line, email, reason: error.message });
    }
  }
  return preview;
}

export function parseBatchAccounts(text: string): ParsedAccount[] {
  const { errors, valid } = previewBatchAccounts(text);
  if (errors.length) throw new ValueError("第 " + errors[0].line + " 行 " + errors[0].reason);
  if (!valid.length) throw new ValueError("未解析到有效账号行（每行需以邮箱开头，例如 邮箱----密码----2FA密钥）");
  return valid.map(({ line: _line, ...account }) => account);
}
