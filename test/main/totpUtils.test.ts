import { describe, expect, it } from "vitest";
import { generateTotp, normalizeTotpSecret, parseBatchAccounts, previewBatchAccounts } from "../../src/main/totpUtils";
import { accountCreateSchema, batchImportSchema, configSchema, startJobSchema, validate } from "../../src/main/schemas";
import { secret } from "./fixtures";

describe("TOTP", () => {
  it.each([
    [" jbsw y3dp-ehpk 3pxp ", secret],
    ["\u200bjbsw\u200cy3dp\u200dehpk\ufeff3pxp\r", secret],
    ["otpauth://totp/OpenAI:u@example.com?secret=" + secret + "&issuer=OpenAI&algorithm=sha1&digits=6&period=30", secret],
    ["my======", "MY======"],
    ["my", "MY"],
    ["  \u200b", ""],
  ])("normalizes %s", (text, expected) => expect(normalizeTotpSecret(text)).toBe(expected));

  it.each([
    "not-valid-base32!@#", "A", "MY=======", "M=Y", "MZX===", "==", "otpauth://totp/OpenAI?issuer=OpenAI",
    "otpauth://hotp/OpenAI?secret=" + secret,
    ...["algorithm=SHA256", "digits=8", "period=60", "period=", "digits=6&digits=6", "algorithm=SHA1&algorithm=SHA1"]
      .map((query) => "otpauth://totp/OpenAI?secret=" + secret + "&" + query),
  ])("rejects invalid data %s", (text) => expect(() => normalizeTotpSecret(text)).toThrow());

  it.each([
    [59, "287082", 1], [60, "359152", 30], [1111111109, "081804", 1], [1111111111, "050471", 29],
    [1234567890, "005924", 30], [2000000000, "279037", 10], [20000000000, "353130", 10],
  ])("generates the RFC 6238 vector at %s", (time, code, remaining) => {
    const key = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(generateTotp(key, time)).toEqual({ code, remaining, period: 30 });
  });
});

describe("batch import", () => {
  it.each(["----", "|", "\t", ","])("preserves the delimited password for %j", (delimiter) => {
    const raw = [" a@example.com ", " \tpw  ", secret, "42", "socks5://127.0.0.1:1080"];
    if (delimiter === "\t" || delimiter === ",") raw[1] = "  pw  ";
    const [account] = parseBatchAccounts(raw.join(delimiter));
    expect(account).toEqual({
      email: "a@example.com", password: raw[1], totp_secret: secret,
      target_account_id: 42, browser_proxy: "socks5://127.0.0.1:1080",
    });
  });

  it("handles whitespace, comments, explanations, and both duplicate flags", () => {
    const text = ["# Comment", "", "请先阅读说明,并保管账号", "a@example.com pw " + secret,
      "A@EXAMPLE.COM,pw2", "person@invalid,pw"].join("\r\n");
    const preview = previewBatchAccounts(text, new Set(["A@example.com"]));
    expect(preview.valid.map((item) => item.password)).toEqual(["pw", "pw2"]);
    expect(preview.skipped.map((item) => item.reason)).toEqual(["注释", "空行", "说明行"]);
    expect(preview.errors).toEqual([{ line: 6, reason: "邮箱格式无效" }]);
    expect(preview.duplicates.map(({ existing, in_batch }) => [existing, in_batch])).toEqual([[true, false], [true, true]]);
  });

  it.each([
    ["missing password", "a@b.com----", /密码/],
    ["duplicate target", "a@b.com|pw||1|2", /只能有一个/],
    ["duplicate proxy", "a@b.com|pw||http://localhost|socks4://localhost", /浏览器代理/],
    ["zero target", "a@b.com|pw||0", /正整数/],
    ["ambiguous extra", "a@b.com|pw||foo", /附加字段/],
    ["no accounts", "说明行", /未解析/],
  ])("rejects %s", (_label, input, error) => expect(() => parseBatchAccounts(input)).toThrow(error));
});

describe("request schemas", () => {
  it("normalizes configuration and preserves raw passwords", () => {
    expect(validate(configSchema, { base_url: " https://example.test/// ", default_group_ids: [4, 2, 4], api_key: " key " }))
      .toMatchObject({ base_url: "https://example.test", default_group_ids: [4, 2], api_key: "key", headless_login: true });
    expect(validate(accountCreateSchema, { email: " a@b.com ", password: "  p  ", display_name: " a " }))
      .toMatchObject({ email: "a@b.com", password: "  p  ", display_name: "a" });
    expect(validate(startJobSchema, { entry_ids: ["b", "a", "a", "b"] }))
      .toEqual({ entry_ids: ["b", "a"], duplicate_ids: ["b", "a"] });
  });

  it.each([
    ["default_group_ids", [true]], ["default_proxy_id", true], ["default_concurrency", false], ["default_priority", true],
    ["default_group_ids", [0]], ["default_proxy_id", 0], ["default_concurrency", 1001], ["default_priority", -1],
  ])("rejects invalid config %s = %j", (field, value) => {
    expect(() => validate(configSchema, { [field]: value })).toThrow(field);
  });

  it.each([
    ["target_account_id", true], ["sub2api_proxy_id", true], ["concurrency", true], ["priority", false],
    ["group_ids", [true]], ["group_ids", [-1]], ["concurrency", 1001], ["priority", 10001],
  ])("rejects invalid account %s = %j", (field, value) => {
    expect(() => validate(accountCreateSchema, { email: "a@b.com", password: "pw", [field]: value })).toThrow(field);
    if (field !== "target_account_id") expect(() => validate(batchImportSchema, { text: "x", [field]: value })).toThrow(field);
  });
});
