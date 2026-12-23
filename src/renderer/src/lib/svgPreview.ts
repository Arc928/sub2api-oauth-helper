const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const EXTERNAL_CSS = /@import\b|url\((?!\s*['"]?#)/i;

export interface SvgPreview {
  src: string;
  notice: string;
}

// Consume every fence, even unrelated languages, so a closing fence cannot
// become the opening of the next block. Try explicit SVGs before examples.
function* svgBlocks(text: string): Generator<string> {
  const fallback: string[] = [];
  let opening: RegExpExecArray | undefined;
  let offset = 0;
  for (const marker of text.matchAll(/^[ \t]*(`{3,}|~{3,})([^`~\r\n]*)$/gm)) {
    if (opening && marker[1].startsWith(opening[1]) && !marker[2].trim()) {
      const language = opening[2].trim().toLowerCase();
      const block = text.slice(offset, marker.index);
      if (language === "svg") yield block;
      else if (!language || language === "html" || language === "xml") fallback.push(block);
      opening = undefined;
    } else {
      if (!opening && offset < marker.index) fallback.push(text.slice(offset, marker.index));
      opening = marker;
    }
    offset = marker.index + marker[0].length;
  }
  yield* fallback;
  if (!opening) yield text.slice(offset);
}

export function getSvgPreview(text: string): SvgPreview {
  let failure: SvgPreview | undefined;
  for (const block of svgBlocks(text)) {
    const start = block.search(/<svg[\s>]/);
    if (start < 0) continue;
    const end = block.lastIndexOf("</svg>");
    if (end < start) continue;
    const preview = previewSvg(block.slice(start, end + 6));
    if (preview.src) return preview;
    failure ??= preview;
  }
  return failure ?? { src: "", notice: "未找到完整的 SVG，已显示模型原文。" };
}

function previewSvg(svg: string): SvgPreview {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  // encodeURIComponent rejects unpaired surrogates even if the XML parser accepts them.
  if (root.localName !== "svg" || (root.namespaceURI && root.namespaceURI !== SVG_NAMESPACE) ||
      doc.querySelector("parsererror") || /[\uD800-\uDFFF]/u.test(svg)) {
    return { src: "", notice: "SVG 格式有误，已显示模型原文。" };
  }
  // Reject obvious prompt violations for review. The security boundary is the
  // browser's SVG image mode, not this inspection: never mount model markup in the DOM.
  const blocked = { src: "", notice: "检测到脚本、嵌入内容或外部引用，仅显示模型原文。" };
  for (const element of doc.getElementsByTagName("*")) {
    if (/^(script|foreignObject)$/i.test(element.localName)) return blocked;
    if (element.localName === "style" && EXTERNAL_CSS.test(element.textContent ?? "")) return blocked;
    for (const attr of element.attributes) {
      if (/^on/i.test(attr.localName) || attr.name === "xml:base" || EXTERNAL_CSS.test(attr.value) ||
          (/^(href|src)$/i.test(attr.localName) && !attr.value.trim().startsWith("#"))) return blocked;
    }
  }
  // Standalone SVG images need a namespace; leave the original response untouched.
  if (!root.hasAttribute("xmlns")) svg = svg.replace("<svg", `<svg xmlns="${SVG_NAMESPACE}"`);
  const notices: string[] = [];
  if (root.getAttribute("viewBox") !== "0 0 800 600") notices.push('viewBox 与要求的 "0 0 800 600" 不一致。');
  if (!doc.querySelector("animate, animateTransform, animateMotion, animateColor, set") && !/@keyframes\b/i.test(svg)) {
    notices.push("未识别到 SMIL 或 CSS 动画。");
  }
  return { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, notice: notices.join(" ") };
}
