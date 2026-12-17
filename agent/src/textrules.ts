// Section 14.3's rules for text the Bridge types into a session (a prompt,
// or a launch's first prompt). Pure: no I/O.

export const TEXT_MIN = 2;
export const TEXT_MAX = 8000;

/**
 * Invisible characters stripped (only for the prefix check) before looking
 * at the first character, together with whitespace and newlines:
 * U+00AD soft hyphen, U+180E Mongolian vowel separator, U+200B zero width
 * space, U+200C ZWNJ, U+200D ZWJ, U+2060 word joiner, U+FEFF BOM / ZWNBSP.
 */
export const INVISIBLE_PREFIX = /^[\s\u00AD\u180E\u200B\u200C\u200D\u2060\uFEFF]+/u;

/** Characters refused anywhere: C0 controls except \n, DEL, C1 controls (U+0080..U+009F, includes the 8-bit CSI U+009B), U+2028, U+2029. */
const FORBIDDEN = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028\u2029]/u;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export type TextResult = { ok: true; text: string } | { ok: false; code: "bad_text" | "refused_prefix"; detail: string };

/**
 * - line ends (\r\n, lone \r) become \n; then the text is trimmed (JS trim:
 *   whitespace, newlines and U+FEFF at both ends);
 * - 2..8000 characters, counted in Unicode code points;
 * - no control characters other than \n: ESC and TAB are refused too;
 * - no lone surrogates;
 * - first visible character `!` or `/` (after leading whitespace, newlines
 *   and the invisible characters above) is refused (`refused_prefix`).
 * The text sent is the trimmed text; the invisible characters are only
 * skipped for the check.
 */
export function checkText(raw: unknown): TextResult {
  if (typeof raw !== "string") return { ok: false, code: "bad_text", detail: "text must be a string" };
  if (raw.length > TEXT_MAX * 4) return { ok: false, code: "bad_text", detail: `longer than ${TEXT_MAX} characters` };
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (LONE_SURROGATE.test(text)) return { ok: false, code: "bad_text", detail: "text holds an unpaired surrogate" };
  const len = [...text].length;
  if (len < TEXT_MIN) return { ok: false, code: "bad_text", detail: `shorter than ${TEXT_MIN} characters` };
  if (len > TEXT_MAX) return { ok: false, code: "bad_text", detail: `longer than ${TEXT_MAX} characters` };
  if (FORBIDDEN.test(text)) return { ok: false, code: "bad_text", detail: "control characters (including ESC and TAB) are not sent" };
  const visible = text.replace(INVISIBLE_PREFIX, "");
  if (visible.startsWith("!") || visible.startsWith("/"))
    return { ok: false, code: "refused_prefix", detail: "prompts that start with ! or / are not sent from the Bridge" };
  return { ok: true, text };
}
