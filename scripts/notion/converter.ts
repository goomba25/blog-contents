import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { NotionError } from "./client.js";

const markdownParser = unified().use(remarkParse).use(remarkGfm).freeze();
const mdxParser = markdownParser().use(remarkMdx).freeze();
const idPattern = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{32}";
const privateId = new RegExp(`\\b(?:${idPattern})\\b`, "i");
const privateAnchor = new RegExp(`^#(?:${idPattern})$`, "i");
const notionHost = /(?:^|\.)(?:notion\.so|notion\.site)$/i;
const referenceTags = new Set(["page", "database", "mention-user", "mention-page",
  "mention-database", "mention-data-source", "mention-agent"]);
const unsupportedTags = new Set(["columns", "column", "audio", "video", "file", "pdf",
  "table_of_contents", "synced_block", "synced_block_reference", "custom-block", "unknown",
  "mention-date", "equation"]);
const notionColors = {
  gray: ["#787774", "#f1f1ef"],
  brown: ["#976d57", "#f4eeee"],
  orange: ["#cc782f", "#fbe9d9"],
  yellow: ["#9d6c13", "#fbf3db"],
  green: ["#448361", "#edf3ec"],
  blue: ["#337ea9", "#e7f3f8"],
  purple: ["#9065b0", "#f6f3f8"],
  pink: ["#c14c8a", "#f9edf2"],
  red: ["#d44c47", "#fcebea"],
};
const inlineColorStyles = new Map(Object.entries(notionColors).flatMap(([name, [text, background]]) => [
  [name, JSON.stringify({ color: text })],
  [name + "_bg", JSON.stringify({ backgroundColor: background, color: "#37352f" })],
]));
const allowedInlineStyles = new Set(inlineColorStyles.values());

interface Span {
  start: number;
  end: number;
}

interface Edit extends Span {
  text: string;
}

interface Tag extends Span {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attributes: string;
}

function fail(message: string): never {
  throw new NotionError(message);
}

function visit(node: Nodes, callback: (node: Nodes) => void): void {
  callback(node);
  if ("children" in node) {
    for (const child of node.children) visit(child, callback);
  }
}

function span(node: Nodes): Span {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) fail("Missing Markdown source position.");
  return { start, end };
}

function applyEdits(source: string, edits: Edit[]): string {
  let cursor = 0;
  const segments: string[] = [];
  for (const edit of edits.sort((left, right) => left.start - right.start)) {
    if (edit.start < cursor) continue;
    segments.push(source.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  return segments.join("") + source.slice(cursor);
}

function readTag(source: string, start: number): Tag | undefined {
  const pattern = /<(\/?)([a-z][\w-]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^"'<>])*)>/iy;
  pattern.lastIndex = start;
  const match = pattern.exec(source);
  if (!match) return;
  const raw = match[3].trim();
  const selfClosing = raw.endsWith("/");
  return {
    name: match[2],
    start,
    end: pattern.lastIndex,
    closing: match[1] === "/",
    selfClosing,
    attributes: selfClosing ? raw.slice(0, -1).trimEnd() : raw,
  };
}

function attributes(tag: Tag, allowed: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  let rest = tag.attributes;
  while (rest) {
    const match = /^([a-z][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?(?=\s|$)/i.exec(rest);
    if (!match || !allowed.includes(match[1]) || result.has(match[1])) {
      fail("Unsupported Notion or HTML attributes.");
    }
    result.set(match[1], match[2] ?? match[3] ?? match[4] ?? "");
    rest = rest.slice(match[0].length).trimStart();
  }
  return result;
}

function linePrefix(source: string, offset: number): string {
  return source.slice(source.lastIndexOf("\n", offset - 1) + 1, offset);
}

function isEscaped(source: string, offset: number): boolean {
  let start = offset;
  while (start > 0 && source[start - 1] === "\\") start--;
  return (offset - start) % 2 === 1;
}

function afterWhitespace(source: string, offset: number): number {
  while (offset < source.length && /\s/.test(source[offset])) offset++;
  return offset;
}

function mapLines(source: string, transform: (line: string, index: number) => string): string {
  return source.split(/(\r?\n)/).map((part, index) => index % 2 ? part : transform(part, index / 2)).join("");
}

function dedent(source: string): string {
  const lines = source.split(/\r?\n/).filter((line) => line.trim());
  let prefix = /^[\t ]*/.exec(lines[0] ?? "")![0];
  for (const line of lines) {
    while (!line.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  return mapLines(source, (line) => line.startsWith(prefix) ? line.slice(prefix.length) : line);
}

function readContainer(source: string, tag: Tag, prefix: string): { body: string; end: number } {
  const nextLine = /^[\t ]*\r?\n/.exec(source.slice(tag.end));
  if (tag.closing || tag.selfClosing) fail("Invalid Notion container layout.");
  if (!nextLine && tag.name === "callout") {
    const close = inlineClosingTag(source, tag);
    const body = source.slice(tag.end, close.start);
    if (!/[\r\n]/.test(body) && /^[ \t]*(?:\r?\n|$)/.test(source.slice(close.end))) {
      return { body: body.trim(), end: close.end };
    }
  }
  if (!nextLine) fail("Invalid Notion container layout.");
  const bodyStart = tag.end + nextLine[0].length;
  const pattern = new RegExp(`^${prefix}</${tag.name}>[ \\t]*(?=\\r?$)`, "gm");
  pattern.lastIndex = bodyStart;
  const close = pattern.exec(source);
  if (!close) fail("Unclosed Notion container.");
  return { body: dedent(source.slice(bodyStart, close.index).replace(/\r?\n$/, "")), end: pattern.lastIndex };
}

function inlineClosingTag(source: string, tag: Tag): Span {
  const opening = tag.name === "span" ? "<span(?=[\\s/>])|" : "";
  const tokens = new RegExp(opening + "</" + tag.name + ">|\x60+", "g");
  const runs = /\x60+/g;
  let depth = 1;
  tokens.lastIndex = tag.end;
  for (let token = tokens.exec(source); token; token = tokens.exec(source)) {
    if (isEscaped(source, token.index)) continue;
    if (token[0] === "<span") {
      const nested = readTag(source, token.index);
      if (nested) {
        if (!nested.selfClosing) depth++;
        tokens.lastIndex = nested.end;
      }
      continue;
    }
    if (token[0][0] === "<") {
      if (--depth === 0) return { start: token.index, end: tokens.lastIndex };
      continue;
    }
    runs.lastIndex = tokens.lastIndex;
    for (let close = runs.exec(source); close; close = runs.exec(source)) {
      if (close[0].length !== token[0].length) continue;
      tokens.lastIndex = runs.lastIndex;
      break;
    }
  }
  fail("Unclosed Notion or HTML inline element.");
}

function tableCell(text: string): string {
  const value = rewriteSyntax(text.trim());
  if (/[\r\n]/.test(value) || markdownParser.parse(value).children.some((node) =>
    node.type !== "paragraph" && node.type !== "html")) {
    fail("HTML table cells must contain single-line inline content.");
  }
  const code: Span[] = [];
  visit(markdownParser.parse(value), (node) => {
    if (node.type === "inlineCode") code.push(span(node));
  });
  return value.replace(/\|/g, (pipe, offset: number) => {
    const inCode = code.some(({ start, end }) => start < offset && offset < end);
    if (inCode && value[offset - 1] === "\\") {
      fail("HTML table contains an inline-code pipe with a preceding backslash.");
    }
    return inCode || !isEscaped(value, offset) ? "\\" + pipe : pipe;
  });
}

function readTable(source: string, opening: Tag, newline: string): { text: string; end: number } {
  const options = attributes(opening, ["fit-page-width", "header-row", "header-column", "style", "width"]);
  const header = options.get("header-row");
  if (opening.selfClosing || opening.closing || ![undefined, "", "true", "false"].includes(header)
    || ["", "true"].includes(options.get("header-column") ?? "false")) {
    fail("Unsupported HTML table header or structure.");
  }

  let cursor = opening.end;
  function nextTag(): Tag {
    const tag = readTag(source, afterWhitespace(source, cursor));
    if (!tag) fail("Invalid HTML table structure.");
    cursor = tag.end;
    return tag;
  }

  const rows: string[][] = [];
  let next = nextTag();
  if (next.name === "colgroup" && !next.closing && !next.selfClosing) {
    attributes(next, ["style", "width"]);
    next = nextTag();
    while (next.name === "col" && !next.closing) {
      attributes(next, ["color", "style", "width"]);
      next = nextTag();
    }
    if (next.name !== "colgroup" || !next.closing || next.attributes || next.selfClosing) {
      fail("Invalid HTML table column group.");
    }
    next = nextTag();
  }

  const hasHead = next.name === "thead" && !next.closing && !next.selfClosing;
  let inHead = hasHead;
  if (hasHead) {
    attributes(next, ["style"]);
    next = nextTag();
  }
  let section = next.name === "tbody" && !next.closing && !next.selfClosing;
  if (section) {
    attributes(next, ["style"]);
    next = nextTag();
  }
  let cellHeader = false;
  while (next.name === "tr" && !next.closing && !next.selfClosing) {
    attributes(next, ["color", "style"]);
    const row: string[] = [];
    next = nextTag();
    const cellName = next.name;
    if (cellName === "th") {
      if (rows.length || header === "false") fail("Unsupported HTML table header row.");
      cellHeader = true;
    }
    while (["td", "th"].includes(cellName) && next.name === cellName && !next.closing && !next.selfClosing) {
      attributes(next, ["color", "style", "width"]);
      const close = inlineClosingTag(source, next);
      row.push(tableCell(source.slice(cursor, close.start)));
      cursor = close.end;
      next = nextTag();
    }
    if (next.name !== "tr" || !next.closing || next.attributes || next.selfClosing || !row.length) {
      fail("Unsupported HTML table row or cell structure.");
    }
    rows.push(row);
    next = nextTag();
    if (inHead) {
      if (next.name !== "thead" || !next.closing || next.attributes || next.selfClosing || header === "false") {
        fail("HTML table supports a single explicit header row.");
      }
      inHead = false;
      next = nextTag();
      if (next.name === "tbody" && !next.closing && !next.selfClosing) {
        attributes(next, ["style"]);
        section = true;
        next = nextTag();
      }
    }
  }
  if (section) {
    if (next.name !== "tbody" || !next.closing || next.attributes || next.selfClosing) {
      fail("Invalid HTML table body.");
    }
    next = nextTag();
  }
  if (inHead || !rows.length || next.name !== "table" || !next.closing || next.attributes || next.selfClosing
    || rows.some((row) => row.length !== rows[0].length)) {
    fail("HTML table must have rectangular rows without merged or nested cells.");
  }

  const width = rows[0].length;
  const headerRow = hasHead || cellHeader || header === "true" || header === "" ? rows.shift()! : Array<string>(width).fill("");
  const format = (row: string[]) => `| ${row.join(" | ")} |`;
  return {
    text: [headerRow, Array<string>(width).fill("---"), ...rows].map(format).join(newline),
    end: cursor,
  };
}

function rewriteSyntax(source: string): string {
  const edits: Edit[] = [];
  const protectedSpans: Span[] = [];
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const tables = new Map<number, { text: string; end: number }>();
  let parserSource = source;
  let tree = markdownParser.parse(parserSource);
  // CommonMark HTML blocks can absorb adjacent tables and code fences.
  // Mask each complete block so that following Markdown is classified at its real offsets.
  while (true) {
    let mask: Edit | undefined;
    visit(tree, (node) => {
      if (mask || node.type !== "html") return;
      const opening = /^\s*(<(?:table|callout|details))(?=[\s>])/.exec(node.value);
      if (!opening) return;
      // A partially consumed list tab can leave virtual spaces in node.value.
      const { start: offset, end } = span(node);
      const start = parserSource.indexOf(opening[1], offset);
      if (start < offset || start >= end) return;
      if (!/^[\t ]*$/.test(linePrefix(source, start))) return;
      const tag = readTag(source, start);
      if (!tag) return;
      let blockEnd: number;
      if (tag.name === "table") {
        const table = readTable(source, tag, newline);
        tables.set(start, table);
        blockEnd = table.end;
      } else {
        blockEnd = readContainer(source, tag, linePrefix(source, start)).end;
      }
      mask = {
        start,
        end: blockEnd,
        text: source.slice(start, blockEnd).replace(/[^\r\n]/g, " "),
      };
    });
    if (!mask) break;
    parserSource = applyEdits(parserSource, [mask]);
    tree = markdownParser.parse(parserSource);
  }
  let nestedCode: Edit | undefined;
  visit(tree, (node) => {
    if (node.type === "text") {
      const { start, end } = span(node);
      // Notion can emit *“quoted text”*suffix, whose closing star is literal in CommonMark.
      const emphasis = /(?<!\*)\*(?![\s*])(?:\\[^\r\n]|[^*\\\r\n])*?(?<=\p{P})\*(?=[\p{L}\p{N}])/gu;
      for (const match of source.slice(start, end).matchAll(emphasis)) {
        const opening = start + match.index;
        if (isEscaped(source, opening) || (opening && !/[\s\p{P}\p{S}]/u.test(source[opening - 1]))) continue;
        const closing = opening + match[0].length - 1;
        edits.push(
          { start: opening, end: opening + 1, text: "<em>" },
          { start: closing, end: closing + 1, text: "</em>" },
        );
      }
    }
    if (node.type === "definition") protectedSpans.push(span(node));
    if (node.type === "link" && source[span(node).start] === "[") {
      const range = span(node);
      const lastChild = node.children.at(-1);
      protectedSpans.push({ start: lastChild ? span(lastChild).end : range.start + 1, end: range.end });
    }
    if (node.type === "code" || node.type === "inlineCode" || node.type === "image") {
      const range = span(node);
      protectedSpans.push(range);
      if (node.type === "code") {
        const fence = /^(?:\x60{3,}|~{3,})[ \t]*/.exec(source.slice(range.start, range.end));
        const prefix = linePrefix(source, range.start);
        // Notion indents the fences of a nested code block but emits its body verbatim.
        if (!nestedCode && fence && /^[ \t]*\t[ \t]*$/.test(prefix)
          && node.position?.start.line === node.position?.end.line) {
          const opening = /^(?:\x60{3,}|~{3,})/.exec(fence[0])![0];
          const bodyStart = source.indexOf("\n", range.start) + 1;
          if (bodyStart) {
            const closing = new RegExp(`^([\\t ]*)${opening[0]}{${opening.length},}[ \\t]*(?=\\r?$)`, "gm");
            closing.lastIndex = bodyStart;
            const close = closing.exec(source);
            if (close?.[1] === prefix) {
              const body = source.slice(bodyStart, close.index);
              if (/^[^\s]/m.test(body)) {
                nestedCode = { start: bodyStart, end: close.index, text: mapLines(body, (line) => line ? prefix + line : line) };
              }
            }
          }
        }
        if (!fence) {
          // MDX disables indented code blocks. Remove only CommonMark's structural indent.
          const prefix = linePrefix(source, range.start).replace(/[^> \t]/g, " ");
          let longestRun = 2;
          for (const run of node.value.matchAll(/~+/g)) longestRun = Math.max(longestRun, run[0].length);
          const delimiter = "~".repeat(longestRun + 1);
          const body = mapLines(node.value, (line) => prefix + line);
          edits.push({ ...range, text: [delimiter, body, prefix + delimiter].join(newline) });
        } else if (node.lang === "c++") {
          const start = range.start + fence[0].length;
          if (source.slice(start, start + 3) === "c++") edits.push({ start, end: start + 3, text: "cpp" });
        }
      }
    }
  });
  if (nestedCode) return rewriteSyntax(applyEdits(source, [nestedCode]));
  protectedSpans.sort((left, right) => left.start - right.start);
  let protectedIndex = 0;
  const tokens = /[<{}]/g;
  for (let match = tokens.exec(source); match; match = tokens.exec(source)) {
    const start = match.index;
    while (protectedSpans[protectedIndex]?.end <= start) protectedIndex++;
    const protectedSpan = protectedSpans[protectedIndex];
    if (protectedSpan && protectedSpan.start <= start) {
      tokens.lastIndex = protectedSpan.end;
      continue;
    }
    if (isEscaped(source, start)) continue;

    if (match[0] !== "<") {
      if (match[0] === "{" && /^\{toggle="true"(?= |})/.test(source.slice(start))) {
        fail("Unsupported Notion toggle heading.");
      }
      const color = match[0] === "{" && /^\{color="(?:gray|brown|orange|yellow|green|blue|purple|pink|red)(?:_bg)?"\}(?=[ \t]*(?:\r?\n|$))/
        .exec(source.slice(start));
      if (color) {
        const previous = source[start - 1];
        const from = previous === " " ? start - 1 : start;
        tokens.lastIndex = start + color[0].length;
        edits.push({ start: from, end: tokens.lastIndex, text: "" });
      } else {
        edits.push({ start, end: start + 1, text: match[0] === "{" ? "&#123;" : "&#125;" });
      }
      continue;
    }

    const autoLink = /^<((?:https?:\/\/|mailto:|notion:)[^<>\s]+|[^<>\s:@]+@[^<>\s:@]+)>/i.exec(source.slice(start));
    if (autoLink) {
      const label = autoLink[1].replace(/^mailto:/i, "");
      const url = label !== autoLink[1] || !label.includes("@") || /^(?:https?|notion):/i.test(label)
        ? autoLink[1] : "mailto:" + label;
      const text = label.replace(/[\\[\]{}]/g, (character) => "\\" + character);
      tokens.lastIndex = start + autoLink[0].length;
      edits.push({ start, end: tokens.lastIndex, text: `[${text}](<${url}>)` });
      continue;
    }

    const tag = readTag(source, start);
    if (!tag) continue;
    const prefix = linePrefix(source, start);
    let end = tag.end;
    let text: string;

    if (referenceTags.has(tag.name) && !tag.closing) {
      attributes(tag, ["url", "color", "inline", "icon"]);
      if (tag.selfClosing) {
        text = "[Notion reference]";
      } else {
        const close = inlineClosingTag(source, tag);
        end = close.end;
        text = rewriteSyntax(source.slice(tag.end, close.start));
      }
    } else if (tag.name === "span" && !tag.selfClosing && !tag.closing) {
      const options = attributes(tag, ["underline", "color"]);
      const underline = options.get("underline");
      const color = options.get("color");
      const style = color === undefined ? undefined : inlineColorStyles.get(color);
      if ((underline !== undefined && underline !== "true") || (color !== undefined && !style) || !options.size) {
        fail("Unsupported Notion inline text formatting.");
      }
      const close = inlineClosingTag(source, tag);
      end = close.end;
      text = rewriteSyntax(source.slice(tag.end, close.start));
      if (underline) text = "<u>" + text + "</u>";
      if (style) text = `<span style={${style}}>${text}</span>`;
    } else if (tag.name === "br" && !tag.closing) {
      attributes(tag, []);
      text = "<br />";
    } else if (tag.name === "empty-block" && tag.selfClosing && !tag.closing) {
      attributes(tag, []);
      if (!/^[\t ]*$/.test(prefix) || !/^[\t ]*(?:\r?\n|$)/.test(source.slice(end))) {
        fail("Notion empty-block must be on its own line.");
      }
      const trailing = /^[\t ]*/.exec(source.slice(end))![0].length;
      end += trailing;
      edits.push({ start: start - prefix.length, end, text: "" });
      tokens.lastIndex = end;
      continue;
    } else if (["callout", "details", "table"].includes(tag.name) && /^[\t ]*$/.test(prefix)) {
      if (tag.name === "table") {
        ({ text, end } = tables.get(start) ?? readTable(source, tag, newline));
        if (!/^[ \t]*(?:\r?\n|$)/.test(source.slice(end))) {
          fail("HTML table must end on its own line.");
        }
        if (start > prefix.length && /[^\s][ \t]*\r?\n$/.test(source.slice(0, start - prefix.length))) {
          text = newline + text;
        }
        if (/^[ \t]*\r?\n[^\r\n]*[^\s]/.test(source.slice(end))) {
          text += newline;
        }
      } else {
        const container = readContainer(source, tag, prefix);
        end = container.end;
        if (tag.name === "callout") {
          const icon = attributes(tag, ["icon", "color"]).get("icon") ?? "";
          if (icon && !/^(?:[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f]|[0-9#*]\ufe0f?\u20e3)+$/u.test(icon)) {
            fail("Unsupported Notion callout icon.");
          }
          let body = rewriteSyntax(container.body);
          if (icon) {
            const first = markdownParser.parse(body).children[0];
            const separator = first?.type === "paragraph" && span(first).start === 0
              && !/^(?:<|\[\^)/.test(body) ? " " : newline.repeat(2);
            body = body ? icon + separator + body : icon;
          }
          text = mapLines(body, (line) => line ? "> " + line : ">");
        } else {
          attributes(tag, ["color"]);
          const summary = /^([\t ]*)<summary>([^\r\n]*)<\/summary>[\t ]*(?:\r?\n|$)/.exec(container.body);
          if (!summary) fail("Notion toggle requires a single-line summary.");
          const title = rewriteSyntax(summary[2]);
          const body = rewriteSyntax(dedent(container.body.slice(summary[0].length)))
            .replace(/^(?:[\t ]*\r?\n)+|(?:\r?\n[\t ]*)+$/g, "");
          text = ["<details>", `<summary>${title}</summary>`, "", body, "", "</details>"].join(newline);
        }
      }
      text = mapLines(text, (line, index) => index > 0 && line ? prefix + line : line);
    } else if (unsupportedTags.has(tag.name)) {
      fail(`Unsupported Notion element: ${tag.name}.`);
    } else if (!["details", "summary"].includes(tag.name)) {
      fail("Unsupported HTML or MDX element.");
    } else {
      fail("Invalid Notion toggle layout.");
    }

    edits.push({ start, end, text });
    tokens.lastIndex = end;
  }
  return applyEdits(source, edits);
}

function parseMdx(source: string) {
  try {
    return mdxParser.parse(source);
  } catch {
    fail("Markdown cannot be safely parsed as MDX.");
  }
}

function linkKind(url: string): "notion" | "normal" {
  if (/^notion:/i.test(url) || privateAnchor.test(url) || privateId.test(url) && !/^[a-z]+:/i.test(url) && !url.startsWith("//")) {
    return "notion";
  }
  const normalized = url.replace(/[\u0000-\u0020\u007f]/g, "");
  if (/^notion:/i.test(normalized)) return "notion";
  const protocol = /^([a-z][a-z0-9+.-]*):/i.exec(normalized)?.[1].toLowerCase();
  if (protocol && !["https", "http", "mailto", "tel"].includes(protocol)) {
    fail("Unsupported Markdown link or image protocol.");
  }
  if ((protocol === "http" || protocol === "https" || /^[\\/]{2}/.test(normalized))) {
    try {
      const parsed = new URL(normalized, "https://example.invalid");
      const host = parsed.hostname.replace(/\.$/, "");
      if (notionHost.test(host) || /(?:^|\.)notion\.com$/i.test(host) && privateId.test(parsed.pathname + parsed.search + parsed.hash)) return "notion";
    } catch {
      fail("Invalid Markdown link or image destination.");
    }
  }
  return "normal";
}

function containsPrivateReference(value: string): boolean {
  return privateId.test(value) || /(?:notion:\/\/|\bnotion\.(?:so|site)\/)/i.test(value);
}

function validateMdxNode(node: Nodes): void {
  switch (node.type) {
    case "mdxJsxFlowElement":
    case "mdxJsxTextElement": {
      const [attribute] = node.attributes;
      if (node.name === "span" && node.attributes.length === 1
        && attribute.type === "mdxJsxAttribute" && attribute.name === "style"
        && typeof attribute.value === "object" && attribute.value
        && allowedInlineStyles.has(attribute.value.value)) break;
      if (!["details", "summary", "br", "u", "em"].includes(node.name ?? "") || node.attributes.length) {
        fail("Unsupported executable or custom MDX markup.");
      }
      break;
    }
    case "mdxjsEsm":
    case "mdxFlowExpression":
    case "mdxTextExpression":
    case "html":
      fail("Unsupported executable or custom MDX markup.");
  }
}

function removePrivateLinks(source: string): string {
  const tree = parseMdx(source);
  const edits: Edit[] = [];
  const destinations = new Map<string, "notion" | "normal">();
  const imageReferences = new Set<string>();
  visit(tree, (node) => {
    validateMdxNode(node);
    if (node.type === "definition" && !destinations.has(node.identifier)) {
      destinations.set(node.identifier, linkKind(node.url));
    }
    if (node.type === "imageReference") imageReferences.add(node.identifier);
  });

  visit(tree, (node) => {
    if (node.type === "definition" && linkKind(node.url) === "notion" && !imageReferences.has(node.identifier)) {
      edits.push({ ...span(node), text: "" });
    }
    if (node.type === "link" && linkKind(node.url) === "notion"
      || node.type === "linkReference" && destinations.get(node.identifier) === "notion") {
      const first = node.children[0];
      const last = node.children.at(-1);
      const label = first && last ? source.slice(span(first).start, span(last).end) : "";
      edits.push({ ...span(node), text: containsPrivateReference(label) ? "" : label });
    }
  });

  const result = applyEdits(source, edits);
  visit(edits.length ? parseMdx(result) : tree, (node) => {
    validateMdxNode(node);
    if (node.type === "link" && linkKind(node.url) === "notion") {
      fail("A private Notion reference remains in Markdown.");
    }
    if (node.type === "image") linkKind(node.url);
    if ((node.type === "text" || node.type === "code" || node.type === "inlineCode")
        && containsPrivateReference(node.value)
      || (node.type === "image" || node.type === "imageReference") && containsPrivateReference(node.alt ?? "")
      || (node.type === "link" || node.type === "definition" || node.type === "image")
        && containsPrivateReference(node.title ?? "")) {
      fail("A private Notion reference remains in Markdown.");
    }
  });
  return result;
}

export function convertMarkdown(source: string): string {
  const markdown = rewriteSyntax(source);
  const edits: Edit[] = [];
  const headingSeparators = new Map<number, string>();
  visit(parseMdx(markdown), (node) => {
    if (node.type === "heading") {
      const { start, end } = span(node);
      if (!/^#{1,6}(?:[ \t]|\r?\n|$)/.test(markdown.slice(start))) return;

      const lineStart = markdown.lastIndexOf("\n", start - 1) + 1;
      const quotePrefix = /^(?:[ \t]*>)+/.exec(markdown.slice(lineStart, start))?.[0] ?? "";
      if (lineStart > 0 && linePrefix(markdown, lineStart - 1).replace(/^[ \t>]+/, "").trim()) {
        const newline = markdown[lineStart - 2] === "\r" ? "\r\n" : "\n";
        headingSeparators.set(lineStart, quotePrefix + newline);
      }

      const following = /^\r?\n([^\n]*)/.exec(markdown.slice(end));
      if (following?.[1].replace(/^[ \t>]+/, "").trim()) {
        const newline = following[0].startsWith("\r\n") ? "\r\n" : "\n";
        headingSeparators.set(end + newline.length, quotePrefix + newline);
      }
      return;
    }
    if (node.type !== "paragraph") return;
    const { start, end } = span(node);
    const inlineSpans = node.children.filter((child) => child.type !== "text").map(span);
    let inlineIndex = 0;
    // Notion v1 uses physical lines for blocks and <br> for in-block line breaks.
    for (const match of markdown.slice(start, end).matchAll(/\r?\n/g)) {
      const offset = start + match.index;
      while (inlineSpans[inlineIndex]?.end <= offset) inlineIndex++;
      if (inlineSpans[inlineIndex]?.start <= offset) continue;

      const nextLine = offset + match[0].length;
      const quotePrefix = /^(?:[ \t]*>)+/.exec(markdown.slice(nextLine, end))?.[0] ?? "";
      edits.push({ start: nextLine, end: nextLine, text: quotePrefix + match[0] });
    }
  });
  for (const [offset, text] of headingSeparators) {
    edits.push({ start: offset, end: offset, text });
  }
  return removePrivateLinks(applyEdits(markdown, edits));
}

export function planImageRewrites(source: string) {
  const definitions = new Map<string, Extract<Nodes, { type: "definition" }>>();
  const linkedDefinitions = new Set<string>();
  const images: Extract<Nodes, { type: "image" | "imageReference" }>[] = [];
  const tree = parseMdx(source);
  visit(tree, (node) => {
    validateMdxNode(node);
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node);
    if (node.type === "linkReference") linkedDefinitions.add(node.identifier);
    if (node.type === "image" || node.type === "imageReference") images.push(node);
  });

  const imageDefinitions = new Set<string>();
  const references = images.map((image) => {
    if (image.type === "image") return { image, url: image.url, title: image.title };
    const definition = definitions.get(image.identifier);
    if (!definition || linkedDefinitions.has(image.identifier)) {
      fail("An image reference definition is missing or shared with a link.");
    }
    imageDefinitions.add(image.identifier);
    return { image, url: definition.url, title: definition.title };
  });

  const originalUrls = new Set(references.map(({ url }) => url).filter(Boolean));
  const exposesImageUrl = (value: string) => {
    for (const url of originalUrls) {
      if (value.includes(url)) return true;
    }
    return false;
  };
  const edits: Edit[] = [];
  visit(tree, (node) => {
    if (node.type === "link" && originalUrls.has(node.url)) {
      fail("An image URL is also used as a normal link.");
    }
    if (node.type === "definition" && originalUrls.has(node.url)) {
      if (linkedDefinitions.has(node.identifier)) fail("An image URL is also used as a normal link.");
      edits.push({ ...span(node), text: "" });
    } else if (node.type === "definition" && imageDefinitions.has(node.identifier)) {
      // A duplicate definition could become active when the first one is removed.
      edits.push({ ...span(node), text: "" });
    }
  });

  return {
    urls: references.map(({ url }) => url),
    rewrite(paths: string[]): string {
      if (paths.length !== references.length || paths.some((path) =>
        !/^\/assets\/[0-9a-f]{64}\/[0-9a-f]{64}\.(?:png|jpg|gif|webp)$/.test(path))) {
        fail("Invalid local image references.");
      }
      const escape = (text: string) => text.replace(/[&\\\[\]"|{}<>\r\n]/g,
        (character) => `&#${character.charCodeAt(0)};`);
      const rewritten = applyEdits(source, [...edits, ...references.map(({ image, title }, index) => ({
        ...span(image),
        text: `![${escape(image.alt ?? "")}](${paths[index]}${title == null ? "" : ` "${escape(title)}"`})`,
      }))]);
      const actual: typeof images = [];
      visit(parseMdx(rewritten), (node) => {
        validateMdxNode(node);
        if ((node.type === "text" || node.type === "code" || node.type === "inlineCode")
            && exposesImageUrl(node.value)
          || (node.type === "image" || node.type === "link" || node.type === "definition")
            && (exposesImageUrl(node.url) || exposesImageUrl(node.title ?? ""))
          || (node.type === "image" || node.type === "imageReference") && exposesImageUrl(node.alt ?? "")) {
          fail("An original image URL remains in the converted Markdown.");
        }
        if (node.type === "image" || node.type === "imageReference") actual.push(node);
      });
      if (actual.length !== paths.length || actual.some((image, index) =>
        image.type !== "image" || image.url !== paths[index] ||
        image.alt !== (references[index].image.alt ?? "") || (image.title ?? null) !== (references[index].title ?? null))) {
        fail("Local image references could not be verified.");
      }
      return rewritten;
    },
  };
}

export function assertPublishableText(text: string, secrets: readonly string[]): void {
  if (secrets.some((secret) => secret && text.includes(secret)) ||
      containsPrivateReference(text) ||
      /[?&](?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|signature|sig|token)=/i.test(text)) {
    fail("Private Notion data or signed URL remains in the post.");
  }
}

export function validatePostBody(body: string, postId: string, secrets: readonly string[]): void {
  assertPublishableText(body, secrets);
  const assetPrefix = `/assets/${postId}/`;
  visit(parseMdx(body), (node) => {
    validateMdxNode(node);
    if (node.type === "imageReference" || (node.type === "image" &&
        (!node.url.startsWith(assetPrefix) || !/^[a-f0-9]{64}\.(?:png|jpg|gif|webp)$/.test(node.url.slice(assetPrefix.length))))) {
      fail("Final post contains an invalid image reference.");
    }
    for (const field of ["value", "url", "alt", "title"] as const) {
      const value = (node as Partial<Record<typeof field, unknown>>)[field];
      if (typeof value === "string") assertPublishableText(value, secrets);
      if (field === "url" && typeof value === "string" && linkKind(value) === "notion") {
        fail("Private Notion data or signed URL remains in the post.");
      }
    }
  });
}
