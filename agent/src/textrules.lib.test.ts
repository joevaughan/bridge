import { test } from "node:test";
import assert from "node:assert/strict";
import { checkText } from "./textrules";

const ok = (raw: unknown) => {
  const r = checkText(raw);
  assert.ok(r.ok, `${JSON.stringify(raw)}: ${r.ok ? "" : r.detail}`);
  return r.ok ? r.text : "";
};
const no = (raw: unknown, code: string) => {
  const r = checkText(raw);
  assert.ok(!r.ok && r.code === code, `${JSON.stringify(raw)} should be ${code}, got ${JSON.stringify(r)}`);
};

test("text: trimming and line ends", () => {
  assert.equal(ok("  hello  "), "hello");
  assert.equal(ok("a\r\nb\rc\nd"), "a\nb\nc\nd");
  assert.equal(ok("\n\n  two\nlines \n\n"), "two\nlines");
  assert.equal(ok("\uFEFFhi\uFEFF"), "hi");
  assert.equal(ok("#memory note"), "#memory note");
  assert.equal(ok("@file.txt please"), "@file.txt please");
  assert.equal(ok("say !hi and /exit"), "say !hi and /exit");
  assert.equal(ok("\u200Bhello"), "\u200Bhello", "invisible characters are kept in what is sent");
});

test("text: length 2..8000 in characters (code points)", () => {
  no("", "bad_text");
  no("a", "bad_text");
  no("   a   ", "bad_text");
  ok("ab");
  ok("x".repeat(8000));
  no("x".repeat(8001), "bad_text");
  ok("😀".repeat(8000)); // 16000 UTF-16 units, 8000 characters
  no("😀".repeat(8001), "bad_text");
  no("😀", "bad_text");
  no(42, "bad_text");
  no(null, "bad_text");
});

test("text: control characters, ESC, TAB, C1 and lone surrogates refused", () => {
  for (const s of ["a\x1bb", "hi\x1b[201~ there", "a\tb", "a\x00b", "a\x7fb", "a\u009bb", "a\u0085b", "a\u2028b", "a\x15b", "a\x03b", "ab\uD800", "ab\uDC00cd"]) no(s, "bad_text");
});

test("text: a first character ! or / is refused, also behind whitespace, newlines and invisible characters", () => {
  for (const s of ["!echo hi", "/exit", "  !ls", "\n\n/help", " \n \t!x", "\u200B!rm -rf x", "\uFEFF/exit", "\u200C\u200D/exit", "\u2060!x", "\u00AD/x", "\u180E!x", "\u200B \u200B/exit", "\n\u200B\n/model"]) {
    no(s, "refused_prefix"); // leading whitespace (the TAB included) is trimmed first
  }
  ok("a/b");
  ok("x!");
  ok("！fullwidth is not a command"); // U+FF01 is not "!"
});
