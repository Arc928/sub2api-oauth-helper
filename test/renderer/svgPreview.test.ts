import { expect, it } from "vitest";
import { getSvgPreview } from "@renderer/lib/svgPreview";

const animation = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">' +
  '<title>骑行</title><circle><animate attributeName="r" values="1;2;1" dur="1s"/></circle></svg>';
const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(animation)}`;

function fence(language: string, body: string): string {
  return `\`\`\`${language}\n${body}\n\`\`\``;
}

it.each([
  ["css", ".cyclist { fill: red; }"],
  ["html", "<p>说明</p>"],
  ["xml", "<notes/>"],
  ["", "示例尺寸：800 × 600"],
])("finds a complete SVG after a separate '%s' fence", (language, body) => {
  const answer = `${fence(language, body)}\n\n动画如下：\n${fence("SVG", animation)}\n`;
  expect(getSvgPreview(answer.replaceAll("\n", "\r\n"))).toEqual({ src, notice: "" });
});

it("prefers a valid explicit SVG over an earlier inline icon and malformed SVG fence", () => {
  const icon = fence("html", "<div><svg><path/></svg></div>");
  const malformed = fence("svg", "<svg><g></svg>");
  expect(getSvgPreview([icon, malformed, fence("svg", animation)].join("\n")).src).toBe(src);
});

it.each(["html", "xml", ""])("accepts a complete SVG in a later '%s' fence without an explicit SVG fence", (language) => {
  const answer = `${fence("css", "svg { color: blue }")}\n${fence(language, animation)}`;
  expect(getSvgPreview(answer).src).toBe(src);
});

it("preserves plain SVG replies with surrounding prose, including after a fenced example", () => {
  const plain = `结果如下：\n${animation}\n以上是完整动画。`;
  expect(getSvgPreview(plain).src).toBe(src);
  expect(getSvgPreview(`${fence("html", "<p>说明</p>")}\n${plain}`).src).toBe(src);
});

it("does not assemble an SVG from fragments in separate fences", () => {
  const answer = `${fence("svg", "<svg><g>")}\n${fence("xml", "</g></svg>")}`;
  expect(getSvgPreview(answer)).toMatchObject({ src: "", notice: expect.stringContaining("原文") });
});

it.each([
  "<svg><script>bad()</script></svg>",
  '<svg><image href="https://example.org/image"/></svg>',
  '<svg><style>path { fill: url(https://example.org/paint) }</style></svg>',
  "<svg><text>\ud800</text></svg>",
  "<svg><path></svg>",
  "<svg><path/>",
])("keeps unsafe or malformed fenced markup out of the image: %s", (body) => {
  const answer = `${fence("css", "svg { color: blue }")}\n${fence("svg", body)}`;
  expect(getSvgPreview(answer)).toMatchObject({ src: "", notice: expect.stringContaining("原文") });
});
