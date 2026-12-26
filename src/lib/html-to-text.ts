import { parse, type DefaultTreeAdapterMap } from "parse5";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const SKIPPED = new Set([
  "head", "iframe", "noscript", "object", "script", "style", "svg", "template",
]);
/** Set apart by a blank line. */
const PARAGRAPHS = new Set([
  "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "ol", "p", "pre", "table", "ul",
]);
/** Started on their own line. */
const LINES = new Set([
  "address", "article", "aside", "dd", "div", "dl", "dt", "fieldset", "figcaption",
  "figure", "footer", "form", "header", "li", "main", "nav", "section", "tr",
]);

function attribute(element: Element, name: string): string {
  return element.attrs.find((entry) => entry.name === name)?.value ?? "";
}

/** Preview text for inbox lists is hidden this way and reads as noise in a body. */
function isHidden(element: Element): boolean {
  return /display\s*:\s*none/i.test(attribute(element, "style"));
}

/** Collects text, deciding on whitespace only once the next text arrives. */
class TextWriter {
  private output = "";
  private newlines = 0;
  private space = false;

  get length(): number {
    return this.output.length;
  }

  since(start: number): string {
    return this.output.slice(start).trim();
  }

  breakLine(count: number): void {
    this.newlines = Math.max(this.newlines, count);
  }

  /** A <br>: one more line, up to the blank line that two of them make. */
  addLine(): void {
    this.newlines = Math.min(2, this.newlines + 1);
  }

  write(value: string): void {
    if (!value) return;
    if (this.output) {
      if (this.newlines > 0) this.output += "\n".repeat(this.newlines);
      else if (this.space) this.output += " ";
    }
    this.newlines = 0;
    this.space = false;
    this.output += value;
  }

  /** Text as a browser would lay it out: runs of whitespace are one space. */
  writeCollapsed(value: string): void {
    const collapsed = value.replace(/[\t\n\f\r ]+/g, " ");
    if (collapsed.startsWith(" ")) this.space = true;
    this.write(collapsed.trim());
    if (collapsed.endsWith(" ")) this.space = true;
  }

  separate(): void {
    this.space = true;
  }

  toString(): string {
    return this.output.trim();
  }
}

/** The readable address of a link, or null when showing it adds nothing. */
function linkTarget(element: Element, text: string): string | null {
  const href = attribute(element, "href").trim();
  if (!/^(?:https?:|mailto:|tel:)/i.test(href)) return null;
  const readable = href.replace(/^(?:mailto|tel):/i, "");
  return readable === text || readable.replace(/^https?:\/\/|\/$/g, "") === text
    ? null
    : readable;
}

/**
 * A plain-text alternative for an HTML email. Mail filters mark down messages
 * that have only an HTML part, and some readers show only text. Returns null
 * when the HTML has no readable text.
 */
export function htmlToText(html: string): string | null {
  const writer = new TextWriter();
  // An explicit stack, because hostile or generated HTML can nest very deeply.
  const stack: (Node | (() => void))[] = [parse(html)];
  const listCounts = new Map<unknown, number>();
  let preformatted = 0;

  while (stack.length > 0) {
    const item = stack.pop()!;
    if (typeof item === "function") {
      item();
      continue;
    }
    if (item.nodeName === "#text") {
      const { value } = item as DefaultTreeAdapterMap["textNode"];
      if (preformatted > 0) writer.write(value.replace(/\r\n?/g, "\n"));
      else writer.writeCollapsed(value);
      continue;
    }

    const children = "childNodes" in item ? item.childNodes : [];
    if ("tagName" in item) {
      const { tagName } = item;
      if (SKIPPED.has(tagName) || isHidden(item)) continue;

      if (tagName === "br") writer.addLine();
      else if (tagName === "hr") writer.breakLine(2);
      else if (tagName === "img") writer.writeCollapsed(attribute(item, "alt"));

      const breaks = PARAGRAPHS.has(tagName) ? 2 : LINES.has(tagName) ? 1 : 0;
      if (breaks > 0) {
        writer.breakLine(breaks);
        stack.push(() => writer.breakLine(breaks));
      }
      if (tagName === "pre") {
        preformatted += 1;
        stack.push(() => (preformatted -= 1));
      } else if (tagName === "td" || tagName === "th") {
        stack.push(() => writer.separate());
      } else if (tagName === "li") {
        const list = item.parentNode;
        const position = (listCounts.get(list) ?? 0) + 1;
        listCounts.set(list, position);
        writer.write(list?.nodeName === "ol" ? `${position}.` : "-");
        writer.separate();
      } else if (tagName === "a") {
        const start = writer.length;
        stack.push(() => {
          const text = writer.since(start);
          const target = linkTarget(item, text);
          if (!target) return;
          if (text) writer.separate();
          writer.write(text ? `(${target})` : target);
        });
      }
    }
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  return writer.toString() || null;
}

/**
 * The text part to deliver: the sender's own, or one derived from the HTML. The
 * stored message keeps what the sender supplied.
 */
export function deliveredText(message: {
  html: string | null;
  text: string | null;
}): string | null {
  if (message.text !== null || message.html === null) return message.text;
  try {
    return htmlToText(message.html);
  } catch {
    // The text part is a courtesy; without it the message is still worth sending.
    return null;
  }
}
