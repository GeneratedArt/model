/** What a browser would read from a page before running any script. */
export interface Page {
  tags: { name: string; attributes: Map<string, string> }[];
  scripts: string[];
  styles: string[];
}

/** Elements whose content is text, so that neither tags nor comments start inside them. */
const TEXT_ONLY = ["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"];

/**
 * Splits HTML into tags and scripts in one pass, following the tokenizer rules of the HTML standard
 * for comments, quotes and text-only elements. A pattern that guesses at these can be made to skip a
 * script that a browser loads. Character references are not decoded.
 */
export function readPage(html: string): Page {
  const page: Page = { tags: [], scripts: [], styles: [] };
  let at = 0;
  /** Matches at the current position and moves past it. */
  const take = (pattern: RegExp): string => {
    pattern.lastIndex = at;
    const text = pattern.exec(html)?.[0] ?? "";
    at += text.length;
    return text;
  };
  /** Moves past the next match. Without one, the rest of the page is inside an open construct. */
  const skipTo = (pattern: RegExp): number => {
    pattern.lastIndex = at;
    const match = pattern.exec(html);
    at = match === null ? html.length : match.index + match[0].length;
    return match?.index ?? html.length;
  };
  /** Inside SVG and MathML a tag can close itself, and a title can hold tags. */
  let foreign = 0;

  for (at = html.indexOf("<"); at >= 0 && at < html.length; at = html.indexOf("<", at)) {
    if (html.startsWith("<!--", at)) {
      at += 4;
      if (take(/-?>/y) === "") skipTo(/--!?>/g);
      continue;
    }
    at += 1;
    if (/[!?]/.test(html.charAt(at)) || /^\/[^a-z]/i.test(html.slice(at, at + 2))) {
      skipTo(/>/g);
      continue;
    }
    const closing = take(/\/(?=[a-z])/iy) !== "";
    const name = take(/[a-z][^\s/>]*/iy).toLowerCase();
    if (name === "") continue;
    const attributes = new Map<string, string>();
    let selfClosing: boolean;
    for (;;) {
      selfClosing = take(/[\s/]*/y).endsWith("/");
      if (at >= html.length) return page; // A tag that never ends is dropped.
      if (take(/>/y) !== "") break;
      const key = take(/=?[^\s/>=]*/y).toLowerCase();
      let value = "";
      if (take(/\s*=\s*/y) !== "") {
        const quote = take(/["']/y);
        const start = at;
        if (quote === "") value = take(/[^\s>]*/y);
        else value = html.slice(start, skipTo(quote === '"' ? /"/g : /'/g));
      }
      // The first of a repeated attribute counts.
      if (!attributes.has(key)) attributes.set(key, value);
    }
    if (name === "svg" || name === "math") {
      if (closing) foreign = Math.max(0, foreign - 1);
      else if (!selfClosing) foreign += 1;
    }
    if (closing) continue;
    page.tags.push({ name, attributes });
    const text = foreign > 0 ? ["script", "style"] : TEXT_ONLY;
    if (!text.includes(name) || (foreign > 0 && selfClosing)) continue;
    const start = at;
    const body = html.slice(start, skipTo(new RegExp(`</${name}(?=[\\s/>])`, "gi")));
    if (at < html.length) at -= name.length + 2; // The closing tag is read as a tag of its own.
    if (name === "script") page.scripts.push(body);
    if (name === "style") page.styles.push(body);
  }
  return page;
}
