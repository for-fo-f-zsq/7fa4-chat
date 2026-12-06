/**
 * 7FA4 Chat · Markdown/HTML → PNG 渲染器（浏览器端 ES module）
 *
 * 背景（H4）：bridge shim 的 `exportMarkdownPng(suggestedName, html)` 在动态 import 本文件后
 * 调用 `renderMarkdownPng(html)` 生成 PNG，再走 `/__rpc` 的 `save-file-to` 保存。旧桌面壳原来是
 * 主进程用 nativeImage 渲染；Tauri 版没有 Node，只能让 webview 里的 canvas 干这件事。
 *
 * 由 `src-tauri/build.rs` 编译期打包，服务端在 `GET /__shim/export-png.js?token=...` 以
 * `text/javascript`（ES module）返回；同源、无外部依赖、不访问网络。
 *
 * 输入：一段**已渲染的 Markdown HTML**（title/body 级，可能含 h1-h6/p/strong/em/code/pre/ul/ol/
 * blockquote/table/br/a/img 等）；输出：`data:image/png;base64,...` 字符串。
 * 覆盖不到所有 HTML 特性（例如图片/复杂表格会退化为占位文本），属已知降级（契约 D3）。
 */

const WIDTH = 800;
const PADDING = 32;
const CONTENT_WIDTH = WIDTH - PADDING * 2;
const MAX_HEIGHT = 12000;
const FONT_STACK =
  'system-ui, -apple-system, "Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Micro Hei", "Microsoft YaHei", sans-serif';
const MONO_STACK =
  '"JetBrains Mono", "Cascadia Mono", "Noto Sans Mono CJK SC", Consolas, "Courier New", monospace';
const TEXT_COLOR = "#1f2329";
const CODE_BG = "#f2f3f5";
const QUOTE_BAR = "#c9cdd4";
const RULE_COLOR = "#e5e6eb";

/** 把一段 HTML 渲染成 PNG dataURL。失败时抛 Error（shim 会转成 {success:false,error}）。 */
export function renderMarkdownPng(html) {
  const text = typeof html === "string" ? html : String(html ?? "");
  const blocks = parseHtml(text);
  if (blocks.length === 0) blocks.push({ kind: "para", spans: [{ text: "（空内容）" }] });

  const canvasFactory = typeof document !== "undefined" ? document.createElement.bind(document) : null;
  if (!canvasFactory) throw new Error("canvas 不可用：当前环境没有 document");
  const measureCanvas = canvasFactory("canvas");
  const measureCtx = measureCanvas.getContext("2d");
  if (!measureCtx) throw new Error("canvas 2d 上下文不可用");

  // ---- 布局：先按最大宽度折行，算出总高度 ----
  const layout = [];
  let y = PADDING;
  for (const block of blocks) {
    const style = styleFor(block);
    measureCtx.font = style.font;
    const lines = wrapSpans(measureCtx, block.spans, style, CONTENT_WIDTH - style.indent);
    if (lines.length === 0) lines.push([{ text: "", style }]);
    const blockHeight = lines.length * style.lineHeight;
    layout.push({ block, style, lines, y, height: blockHeight });
    y += blockHeight + style.gap;
  }
  const height = Math.min(MAX_HEIGHT, Math.max(120, Math.ceil(y - PADDING + PADDING)));

  const canvas = canvasFactory("canvas");
  canvas.width = WIDTH;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 2d 上下文不可用");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, WIDTH, height);
  ctx.textBaseline = "alphabetic";

  for (const item of layout) {
    drawBlock(ctx, item);
  }
  return canvas.toDataURL("image/png");
}

export default renderMarkdownPng;

// ---------------------------------------------------------------------------
// HTML → 块模型
// ---------------------------------------------------------------------------

const HEADING_SIZE = { 1: 34, 2: 28, 3: 24, 4: 21, 5: 19, 6: 17 };

function parseHtml(html) {
  const cleaned = String(html)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, "");
  let doc = null;
  try {
    if (typeof DOMParser !== "undefined") {
      doc = new DOMParser().parseFromString(cleaned, "text/html");
    }
  } catch (_err) {
    doc = null;
  }
  if (!doc || !doc.body) {
    return parsePlainText(cleaned);
  }
  const blocks = [];
  for (const node of Array.from(doc.body.childNodes)) collectBlocks(node, blocks);
  if (blocks.length === 0) {
    const spans = [];
    collectSpans(doc.body, spans);
    if (spans.some((span) => span.text.trim() !== "")) blocks.push({ kind: "para", spans });
  }
  return blocks;
}

function parsePlainText(html) {
  const text = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => ({ kind: "para", spans: [{ text: line }] }));
}

function collectBlocks(node, blocks) {
  if (node.nodeType === 3) {
    const text = node.textContent.replace(/\s+/g, " ").trim();
    if (text) blocks.push({ kind: "para", spans: [{ text }] });
    return;
  }
  if (node.nodeType !== 1) return;
  const tag = (node.tagName || "").toLowerCase();
  if (tag === "br") {
    blocks.push({ kind: "para", spans: [{ text: "\n" }] });
    return;
  }
  if (tag === "hr") {
    blocks.push({ kind: "rule", spans: [] });
    return;
  }
  if (/^h[1-6]$/.test(tag)) {
    const spans = [];
    collectSpans(node, spans);
    if (spans.length) blocks.push({ kind: "heading", level: Number(tag[1]), spans });
    return;
  }
  if (tag === "pre") {
    const spans = [];
    collectSpans(node, spans, { mono: true, preserveNl: true });
    blocks.push({ kind: "code", spans });
    return;
  }
  if (tag === "blockquote") {
    const spans = [];
    collectSpans(node, spans);
    blocks.push({ kind: "quote", spans });
    return;
  }
  if (tag === "ul" || tag === "ol") {
    let index = 1;
    for (const li of Array.from(node.children)) {
      if ((li.tagName || "").toLowerCase() !== "li") continue;
      const spans = [];
      collectSpans(li, spans);
      const marker = tag === "ol" ? `${index}. ` : "• ";
      blocks.push({ kind: "list", marker, spans });
      index += 1;
    }
    return;
  }
  if (tag === "table") {
    const spans = [];
    collectSpans(node, spans);
    if (spans.length) blocks.push({ kind: "code", spans });
    return;
  }
  if (/^(p|div|section|article|header|footer|figure|figcaption|dl|dt|dd)$/.test(tag)) {
    const spans = [];
    collectSpans(node, spans);
    if (spans.some((span) => span.text.trim() !== "")) blocks.push({ kind: "para", spans });
    return;
  }
  if (tag === "img") {
    const alt = node.getAttribute("alt") || "image";
    blocks.push({ kind: "para", spans: [{ text: `[${alt}]`, italic: true }] });
    return;
  }
  // 其余未知元素：递归子节点。
  for (const child of Array.from(node.childNodes)) collectBlocks(child, blocks);
}

function collectSpans(node, spans, style = {}) {
  if (node.nodeType === 3) {
    spans.push({ text: node.textContent, ...style });
    return;
  }
  if (node.nodeType !== 1) return;
  const tag = (node.tagName || "").toLowerCase();
  if (tag === "br") {
    spans.push({ text: "\n" });
    return;
  }
  if (tag === "img") {
    spans.push({ text: `[${node.getAttribute("alt") || "image"}]`, italic: true });
    return;
  }
  if (tag === "a") {
    const text = node.textContent || node.getAttribute("href") || "";
    spans.push({ text, underline: true, ...style });
    return;
  }
  const next = { ...style };
  if (tag === "strong" || tag === "b") next.bold = true;
  if (tag === "em" || tag === "i") next.italic = true;
  if (tag === "code" || tag === "kbd" || tag === "samp" || tag === "tt") next.mono = true;
  if (tag === "del" || tag === "s") next.strike = true;
  if (tag === "sup" || tag === "sub") next.small = true;
  for (const child of Array.from(node.childNodes)) collectSpans(child, spans, next);
}

// ---------------------------------------------------------------------------
// 样式 & 折行
// ---------------------------------------------------------------------------

function styleFor(block) {
  if (block.kind === "heading") {
    const size = HEADING_SIZE[block.level] || 20;
    return { size, lineHeight: Math.round(size * 1.42), font: `700 ${size}px ${FONT_STACK}`, gap: 14, indent: 0, color: TEXT_COLOR };
  }
  if (block.kind === "code") {
    const size = 14;
    return {
      size,
      lineHeight: Math.round(size * 1.65),
      font: `${size}px ${MONO_STACK}`,
      gap: 18,
      indent: 0,
      color: TEXT_COLOR,
      codeBlock: true,
    };
  }
  if (block.kind === "quote") {
    return { size: 16, lineHeight: 26, font: `16px ${FONT_STACK}`, gap: 16, indent: 14, color: "#4e5969", quote: true };
  }
  if (block.kind === "list") {
    return { size: 16, lineHeight: 26, font: `16px ${FONT_STACK}`, gap: 6, indent: 20, color: TEXT_COLOR };
  }
  if (block.kind === "rule") {
    return { size: 16, lineHeight: 20, font: `16px ${FONT_STACK}`, gap: 20, indent: 0, color: TEXT_COLOR, rule: true };
  }
  return { size: 16, lineHeight: 26, font: `16px ${FONT_STACK}`, gap: 12, indent: 0, color: TEXT_COLOR };
}

/** 按 CONTENT_WIDTH 宽度把 spans 折成行：每行是 [{text, style}]。 */
function wrapSpans(ctx, spans, blockStyle, maxWidth) {
  const lines = [];
  let current = [];
  let lineWidth = 0;
  const newline = () => {
    lines.push(current);
    current = [];
    lineWidth = 0;
  };
  for (const span of spans) {
    const font = spanFont(span, blockStyle);
    ctx.font = font;
    const tokens = tokenize(span.text);
    for (const token of tokens) {
      if (token === "\n") {
        newline();
        continue;
      }
      const tokenWidth = ctx.measureText(token).width;
      if (lineWidth + tokenWidth > maxWidth && lineWidth > 0) {
        newline();
        if (token === " " || token === "\u3000") continue;
      }
      current.push({ text: token, span, font, color: blockStyle.color });
      lineWidth += tokenWidth;
    }
  }
  lines.push(current);
  return lines.filter((line, i) => line.length > 0 || i === lines.length - 1);
}

function spanFont(span, blockStyle) {
  let weight = blockStyle.font.startsWith("700 ") ? "700" : "400";
  let style = "normal";
  let family = blockStyle.codeBlock ? MONO_STACK : FONT_STACK;
  if (span.bold) weight = "700";
  if (span.italic) style = "italic";
  if (span.mono) family = MONO_STACK;
  return `${style} ${weight} ${blockStyle.size}px ${family}`;
}

/** 把文本切成可断行的 token：CJK 逐字，拉丁单词整体（保留空格到 token 末尾）。 */
function tokenize(text) {
  const tokens = [];
  let buffer = "";
  const flush = () => {
    if (buffer) {
      tokens.push(buffer);
      buffer = "";
    }
  };
  for (const ch of String(text ?? "")) {
    if (ch === "\n") {
      flush();
      tokens.push("\n");
      continue;
    }
    if (isCjk(ch) || ch === " ") {
      flush();
      tokens.push(ch);
      continue;
    }
    buffer += ch;
  }
  flush();
  return tokens;
}

function isCjk(ch) {
  const code = ch.codePointAt(0) || 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x3000 && code <= 0x303f)
  );
}

// ---------------------------------------------------------------------------
// 绘制
// ---------------------------------------------------------------------------

function drawBlock(ctx, item) {
  const { block, style, lines, y, height } = item;
  const baseX = PADDING;

  if (style.rule) {
    ctx.strokeStyle = RULE_COLOR;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(baseX, y + 4);
    ctx.lineTo(baseX + CONTENT_WIDTH, y + 4);
    ctx.stroke();
    return;
  }
  if (style.quote) {
    ctx.fillStyle = QUOTE_BAR;
    ctx.fillRect(baseX, y, 3, height);
  }
  if (style.codeBlock) {
    roundedRect(ctx, baseX, y - 4, CONTENT_WIDTH, height + 8, 6);
    ctx.fillStyle = CODE_BG;
    ctx.fill();
  }

  let lineY = y + style.size;
  let listFirst = block.kind === "list" ? block.marker : "";
  for (const line of lines) {
    const bulletText = listFirst;
    listFirst = "";
    let x = baseX + style.indent;
    if (bulletText) {
      ctx.font = style.font;
      ctx.fillStyle = style.color;
      ctx.fillText(bulletText, x - 20, lineY);
    }
    for (const piece of line) {
      ctx.font = piece.font;
      ctx.fillStyle = piece.color || TEXT_COLOR;
      if (piece.span.underline) {
        const w = ctx.measureText(piece.text).width;
        ctx.fillRect(x, lineY + 3, w, 1);
      }
      ctx.fillText(piece.text, x, lineY);
      x += ctx.measureText(piece.text).width;
    }
    lineY += style.lineHeight;
  }

  // 列表续行缩进用 style.indent；代码块再压一行说明不需要。
  if (block.kind === "code") {
    // 代码块内已经画了背景；无需额外处理。
  }
}

function roundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
  ctx.strokeStyle = "#e5e6eb";
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = CODE_BG;
  ctx.fill();
}
