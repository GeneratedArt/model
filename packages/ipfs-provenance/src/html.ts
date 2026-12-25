/** What a browser would read from a page before running any script. */
export interface Page {
  tags: { name: string; attributes: Map<string, string> }[];
  scripts: { type: string; body: string }[];
  styles: string[];
  /**
   * False when a browser may split the page differently, and the difference may hide a tag. That can
   * happen only around the elements in `UNCERTAIN`, so other pages are read exactly.
   */
  complete: boolean;
}

/** Whether markup inside these is text depends on their surroundings or on scripting. */
const UNCERTAIN = ["svg", "math", "noscript", "select"];
/** The same for good, because nothing closes them reliably. */
const LASTING = ["frameset", "plaintext"];
/** Inside SVG or MathML these switch back to HTML rules. */
const SWITCHING = "title desc foreignobject annotation-xml mi mo mn ms mtext".split(" ");

/** Elements whose content is text, so that neither tags nor comments start inside them. */
const TEXT_ONLY = ["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"];

/**
 * Splits HTML into tags and scripts in one pass, following the tokenizer rules of the HTML standard
 * for comments, quotes and text-only elements. A pattern that guesses at these can be made to skip a
 * script that a browser loads. Character references are not decoded.
 *
 * It does not build the tree, which some elements need. While one of those is open, anything skipped
 * that contains a `<` makes the page incomplete.
 */
export function readPage(html: string): Page {
  const page: Page = { tags: [], scripts: [], styles: [], complete: true };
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
  const open: string[] = [];
  let lasting = false;
  /** Called for everything that is not reported as a tag. */
  const skipped = (from: number, to = at): void => {
    if ((lasting || open.length > 0) && html.slice(from, to).includes("<")) page.complete = false;
  };

  for (at = html.indexOf("<"); at >= 0 && at < html.length; at = html.indexOf("<", at)) {
    if (html.startsWith("<!--", at)) {
      at += 4;
      const from = at;
      if (take(/-?>/y) === "") skipTo(/--!?>/g);
      skipped(from);
      continue;
    }
    at += 1;
    if (/[!?]/.test(html.charAt(at)) || /^\/[^a-z]/i.test(html.slice(at, at + 2))) {
      const from = at;
      skipTo(/>/g);
      // Chromium may preload from inside one of these, even where the standard ignores it.
      if (html.slice(from, at).includes("<")) page.complete = false;
      continue;
    }
    const closing = take(/\/(?=[a-z])/iy) !== "";
    const name = take(/[a-z][^\t\n\f\r />]*/iy).toLowerCase();
    if (name === "") continue;
    const tag = at;
    const attributes = new Map<string, string>();
    let selfClosing: boolean;
    for (;;) {
      selfClosing = take(/[\t\n\f\r /]*/y).endsWith("/");
      if (at >= html.length) {
        skipped(tag);
        return page; // A tag that never ends is dropped.
      }
      if (take(/>/y) !== "") break;
      const key = take(/=?[^\t\n\f\r />=]*/y).toLowerCase();
      let value = "";
      if (take(/[\t\n\f\r ]*=[\t\n\f\r ]*/y) !== "") {
        const quote = take(/["']/y);
        const start = at;
        if (quote === "") value = take(/[^\t\n\f\r >]*/y);
        else value = html.slice(start, skipTo(quote === '"' ? /"/g : /'/g));
      }
      // The first of a repeated attribute counts, but Chromium preloads by a later `rel`.
      if (!attributes.has(key)) attributes.set(key, value);
      else if (key === "rel") page.complete = false;
    }
    skipped(tag);
    if (closing) {
      if (open.at(-1) === name) open.pop();
      else if (open.includes(name)) lasting = true;
      continue;
    }
    page.tags.push({ name, attributes });
    // Inside SVG and MathML a tag can close itself, and a title can hold tags.
    const foreign = open.includes("svg") || open.includes("math");
    const closed = selfClosing && (foreign || name === "svg" || name === "math");
    if (LASTING.includes(name) || open.length > 100) lasting = true;
    if (
      !lasting &&
      !closed &&
      (UNCERTAIN.includes(name) || (foreign && SWITCHING.includes(name)))
    ) {
      open.push(name);
    }
    // Where a paragraph came before, HTML rules apply again and the slash means nothing.
    if (closed && foreign && TEXT_ONLY.includes(name)) page.complete = false;
    if (closed || !(foreign ? ["script", "style"] : TEXT_ONLY).includes(name)) continue;
    const start = at;
    const body = html.slice(start, skipTo(new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi")));
    skipped(start, start + body.length);
    // `<!--` and then `<script` make a browser look for a later closing tag.
    const comment = name === "script" ? body.indexOf("<!--") : -1;
    if (comment >= 0 && /<script/i.test(body.slice(comment))) page.complete = false;
    if (at < html.length) at -= name.length + 2; // The closing tag is read as a tag of its own.
    if (name === "script") {
      page.scripts.push({ type: (attributes.get("type") ?? "").trim().toLowerCase(), body });
    }
    if (name === "style") page.styles.push(body);
  }
  return page;
}
