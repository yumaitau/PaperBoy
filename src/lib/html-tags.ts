import { Tokenizer, TokenizerMode, type Token } from "parse5";

export type HtmlTag = Token.TagToken & { location: Token.LocationWithAttributes };

/** Elements whose content is text, also where it looks like tags. */
const TEXT_CONTENT = new Map<string, Tokenizer["state"]>([
  ["iframe", TokenizerMode.RAWTEXT],
  ["noembed", TokenizerMode.RAWTEXT],
  ["noframes", TokenizerMode.RAWTEXT],
  ["script", TokenizerMode.SCRIPT_DATA],
  ["style", TokenizerMode.RAWTEXT],
  ["textarea", TokenizerMode.RCDATA],
  ["title", TokenizerMode.RCDATA],
  ["xmp", TokenizerMode.RAWTEXT],
]);

/**
 * Every tag of an HTML document with its place in the text, found by the rules
 * that browsers follow, in time proportional to the length. It builds no tree,
 * so HTML that is made to be slow to build is not slow here.
 */
export function forEachTag(
  html: string,
  visit: { end?: (tag: HtmlTag) => void; start?: (tag: HtmlTag) => void },
): void {
  const ignore = () => {};
  const tokenizer = new Tokenizer(
    { sourceCodeLocationInfo: true },
    {
      onCharacter: ignore,
      onComment: ignore,
      onDoctype: ignore,
      onEndTag: (tag) => visit.end?.(tag as HtmlTag),
      onEof: ignore,
      onNullCharacter: ignore,
      onStartTag: (tag) => {
        visit.start?.(tag as HtmlTag);
        const content = TEXT_CONTENT.get(tag.tagName);
        if (content !== undefined) tokenizer.state = content;
      },
      onWhitespaceCharacter: ignore,
    },
  );
  tokenizer.write(html, true);
}

export function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
