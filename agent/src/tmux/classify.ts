// Section 14.1: what a Claude Code pane is showing, from `capture-pane -p -e`
// of its visible screen. Pure: no I/O. Strict: when in doubt, "unknown".
//
// Built from the pane lines quoted in docs/SPIKE-2.3.md (Claude Code 2.1.351):
// B13 (states), E5 (mode lines), A2 (trust), A5 (bypass), D2 (exit dialog),
// C3 (Rewind). Everything is anchored on the BOTTOM of the screen: dialogs and
// the input box are drawn there, so text higher up (a transcript that quotes
// "Do you want to proceed?") is never read as a dialog.

export type PaneState = "trust" | "bypass" | "permission" | "question" | "exit_dialog" | "overlay" | "working" | "idle" | "unknown";

/** Mode names as the hub and hooks use them ("default" is what the pane calls manual). */
export type PaneMode = "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" | "bypassPermissions";

export interface Classification {
  state: PaneState;
  /** Read from the last line; null when it does not name exactly one mode (e.g. a dialog covers it). */
  mode: PaneMode | null;
  /** True only when an input box was found and holds nothing, or only dimmed text. */
  inputEmpty: boolean;
  /** The box's typed (non-dimmed) text, when there is some. Never logged. */
  inputText?: string;
  /** Which signs decided it (for tests and logs; holds no pane text). */
  detail: string;
  /** trust / bypass: the line the ❯ pointer is on ("no" | "yes"), else undefined. */
  pointer?: "no" | "yes" | "other";
  /**
   * trust: the folder the dialog names (the one line after "Accessing
   * workspace:"). Absent when it is missing or drawn over more than one line
   * (a long path wraps): the agent then refuses to answer the dialog.
   */
  folder?: string;
  /** exit_dialog: the lines listed under "The following will stop when you exit:". */
  stops?: string[];
  /** A queued-prompt line is shown ("Queued · ctrl+x ctrl+s to send now"). */
  queued?: boolean;
  /**
   * The input box is followed by a slash-command list instead of the status
   * line (typing "/" opens one). The state stays "unknown"; inputText is set.
   * Used only to confirm the agent's own "/exit" before its Enter.
   */
  slashMenu?: boolean;
}

// ---------------------------------------------------------------- SGR ----

/**
 * Dimmed text, as this classifier decides it: SGR 2 (faint), foreground 90
 * (bright black), 256-colour 8 or 232..250 (the darker greys; 251..255 are
 * near white and are NOT dim), or truecolour with r, g and b within 12 of
 * each other and between 64 and 200. Background colours are ignored.
 */
interface Cell {
  ch: string;
  dim: boolean;
}

export function parseSgrLine(line: string): Cell[] {
  const cells: Cell[] = [];
  let faint = false;
  let greyFg = false;
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === "\x1b") {
      const next = line[i + 1];
      if (next === "[") {
        // CSI: parameters, then a final byte 0x40..0x7e.
        let j = i + 2;
        while (j < line.length && !(line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e)) j++;
        if (line[j] === "m") {
          const ps = line.slice(i + 2, j);
          const p = ps === "" ? [0] : ps.split(/[;:]/).map((x) => (x === "" ? 0 : Number(x)));
          for (let k = 0; k < p.length; k++) {
            const v = p[k];
            if (v === 0) {
              faint = false;
              greyFg = false;
            } else if (v === 2) faint = true;
            else if (v === 22 || v === 1) faint = v === 22 ? false : faint;
            else if ((v >= 30 && v <= 37) || v === 39 || (v >= 91 && v <= 97)) greyFg = false;
            else if (v === 90) greyFg = true;
            else if (v === 38) {
              if (p[k + 1] === 5) {
                const n = p[k + 2];
                greyFg = n === 8 || (n >= 232 && n <= 250);
                k += 2;
              } else if (p[k + 1] === 2) {
                // 38;2;r;g;b (or 38:2::r:g:b with a colour-space id; take the last three)
                let r = p[k + 2],
                  g = p[k + 3],
                  b = p[k + 4];
                let skip = 4;
                if (p.length - k >= 6 && ps.includes(":")) {
                  r = p[k + 3];
                  g = p[k + 4];
                  b = p[k + 5];
                  skip = 5;
                }
                const lo = Math.min(r, g, b);
                const hi = Math.max(r, g, b);
                greyFg = hi - lo <= 12 && lo >= 64 && hi <= 200;
                k += skip;
              }
            } else if (v === 48) {
              if (p[k + 1] === 5) k += 2;
              else if (p[k + 1] === 2) k += 4;
            }
          }
        }
        i = j + 1;
        continue;
      }
      if (next === "]") {
        // OSC (e.g. hyperlinks): up to BEL or ST.
        let j = i + 2;
        while (j < line.length && line[j] !== "\x07" && !(line[j] === "\x1b" && line[j + 1] === "\\")) j++;
        i = line[j] === "\x07" ? j + 1 : j + 2;
        continue;
      }
      i += 2;
      continue;
    }
    const cp = line.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    cells.push({ ch, dim: faint || greyFg });
    i += ch.length;
  }
  return cells;
}

export function stripSgr(line: string): string {
  return parseSgrLine(line)
    .map((c) => c.ch)
    .join("");
}

// ------------------------------------------------------------- lines ----

const RULE = /^[─━═╌╍┄┅]{10,}$/;
/**
 * The input box's TOP rule. Claude Code writes a session's name into its right end when it has one:
 * "──────────────── bridge-agent-shell-fyre ─" (seen on fyre, 18 December 2026, Claude Code 2.1.352;
 * without this the named Chat session read as "no input box at the bottom"). A rule of at least ten
 * characters, then at most one label of up to 80 characters with no rule character in it, then a
 * short rule. The bottom rule never has a label and is still matched by RULE alone.
 */
const TOP_RULE = /^[─━═╌╍┄┅]{10,}(?: [^\s─━═╌╍┄┅][^─━═╌╍┄┅]{0,78} [─━═╌╍┄┅]{1,8})?$/;
const BORDER = /^[│┃|]\s?|\s?[│┃|]$/g;

/** A line as matched: SGR removed, box sides and outer spaces removed. */
function norm(line: string): string {
  return line.replace(/\s+$/, "").trim().replace(BORDER, "").trim();
}

const MODES: [RegExp, PaneMode][] = [
  [/\bmanual mode on\b/, "default"],
  [/\baccept edits on\b/, "acceptEdits"],
  [/\bplan mode on\b/, "plan"],
  [/\bauto mode on\b/, "auto"],
  [/\bdon't ask on\b/, "dontAsk"],
  [/\bbypass permissions on\b/i, "bypassPermissions"],
];

function modesIn(line: string): PaneMode[] {
  return MODES.filter(([re]) => re.test(line)).map(([, m]) => m);
}

/** One item of a key-hint footer: "esc to cancel", "↑/↓ to navigate", "ctrl+x r to report unwanted prompt". */
const FOOTER_ITEM = /^(?:esc|enter|tab|space|shift\+tab|[↑↓←→]\/[↑↓←→]|[↑↓←→]|ctrl\+[a-z](?: (?:ctrl\+)?[a-z])?)(?: twice)? to [a-z][a-z ]{0,60}$/;

/** A whole line that is a key-hint footer; returns its items, or null. */
function footerItems(l: string): string[] | null {
  if (!l) return null;
  const items = l.split(" · ").map((x) => x.trim());
  if (!items.every((x) => FOOTER_ITEM.test(x))) return null;
  return items;
}

const OPTION = /^(❯\s*)?(\d{1,2})\.\s+\S/;
const POINTED = /^❯\s*/;
/**
 * The pointer of the INPUT BOX's first line. Claude Code draws it as ">" where it takes the terminal
 * not to have the glyph: agent-shell's own Chat pty on Windows shows ">" then a no-break space, with
 * no "❯" anywhere on the screen (read from the live screen on fyre, 18 December 2026, Claude Code
 * 2.1.352). Only the box, found between its two rules, is read this way; the pointer of a dialog's
 * options stays "❯" alone, so a dialog drawn with ">" reads as unknown and nothing acts on it.
 */
const BOX_POINTED = /^[❯>]\s*/;

/** The typed (non-dimmed) text of the input box's lines, the pointer (❯ or >) removed. */
function boxText(boxRaw: string[]): string {
  let typed = "";
  boxRaw.forEach((raw, idx) => {
    let cells = parseSgrLine(raw);
    if (idx === 0) {
      // The pointer is the first thing on the line that is not a space or a box side.
      const k = cells.findIndex((c) => c.ch === "❯" || c.ch === ">");
      const before = k < 0 ? "x" : cells.slice(0, k).map((c) => c.ch).join("").replace(/[\s│┃|]/g, "");
      if (before === "") cells = cells.slice(k + 1);
    }
    const t = cells
      .map((c) => (c.dim ? " " : c.ch))
      .join("")
      .replace(BORDER, "")
      .trim();
    if (t) typed += (typed ? "\n" : "") + t;
  });
  return typed;
}

// --------------------------------------------------------- classifier ----

const UNKNOWN = (detail: string): Classification => ({ state: "unknown", mode: null, inputEmpty: false, detail });

/** The line Claude Code leaves when a turn ends: "✻ Churned for 12s · done 15:26" (with an optional "· 1 shell still running"). */
const TURN_DONE = /^\S\s+\S+ for \d[\dhms ]* · done \d{1,2}:\d{2}\b/;

/** Hint lines Claude Code draws that are not dialogs (key hints that do nothing to a sent prompt). */
const BENIGN_HINT = /^(?:ctrl\+y to paste deleted text|paste again to expand|esc to interrupt)$/;

/** Status-area lines that may sit beside the mode line (seen on pyra; dropped wherever they are, unless they name a mode). */
const STATUS_FURNITURE = /focus-events|\/effort\b/;

/**
 * The most lines the status area under the input box may have. Claude Code
 * draws its own line (the mode line) at the bottom; a `statusLine` setting
 * adds the script's output above it (fyre: one or two lines). More than this
 * and no box is found: unknown.
 */
const STATUS_MAX = 6;

/**
 * Classify the visible screen. `capture` is `capture-pane -p -e` output
 * (lines separated by \n); SGR is used only to decide whether input-box text
 * is dimmed.
 *
 * Claude Code draws its live area (dialogs, the input box, the status line)
 * below everything it has printed, and each finished turn leaves a
 * "✻ … for Ns · done HH:MM" line in the printed part. So only the lines after
 * the last such line (or the bottom 40 lines when there is none) can be a
 * live dialog. Any dialog sign there makes the state a dialog, or "unknown"
 * when the signs do not make up one known dialog, whatever the input box and
 * status line below it say: text can be typed under an open dialog.
 */
export function classifyPane(capture: string): Classification {
  if (typeof capture !== "string") return UNKNOWN("no capture");
  const rawLines = capture.replace(/\r/g, "").split("\n");
  const plain = rawLines.map((l) => stripSgr(l).replace(/\s+$/, ""));
  let n = plain.length;
  while (n > 0 && plain[n - 1].trim() === "") n--;
  if (n === 0) return UNKNOWN("blank screen");
  const L = plain.slice(0, n).map(norm);
  const last = L[n - 1];

  // ---- the input box: rule, "❯ …" (and continuation lines), rule, then 1..STATUS_MAX status lines.
  let r2 = -1;
  for (let i = n - 2; i >= Math.max(0, n - 1 - STATUS_MAX); i--) {
    if (RULE.test(L[i])) {
      r2 = i;
      break;
    }
  }
  let r1 = -1;
  if (r2 > 0) {
    for (let i = r2 - 1; i >= Math.max(0, r2 - 40); i--) {
      if (TOP_RULE.test(L[i])) {
        r1 = i;
        break;
      }
    }
  }
  const box = r1 >= 0 && r2 - r1 >= 2 && BOX_POINTED.test(L[r1 + 1]);

  // ---- the live region: after the last turn-done line.
  let liveStart = Math.max(0, n - 40);
  for (let i = (box ? r1 : n) - 1; i >= 0; i--) {
    if (TURN_DONE.test(L[i])) {
      liveStart = i + 1;
      break;
    }
  }
  // A second rule + "❯" pair above the box in the live area: two input boxes.
  // A status script that prints a rule and a ❯ line could draw a fake box
  // under the real one and so hide what is typed in the real one.
  if (box) for (let i = liveStart; i < r1 - 1; i++) if (TOP_RULE.test(L[i]) && BOX_POINTED.test(L[i + 1])) return UNKNOWN("two input boxes");

  const region: { i: number; l: string }[] = [];
  for (let i = liveStart; i < n; i++) if (!(box && i > r1 && i < r2) && !(box && i > r2)) region.push({ i, l: L[i] });
  const joined = region.map((x) => x.l).join(" ").replace(/\s+/g, " ");

  const has = (re: RegExp) => region.some((x) => re.test(x.l));
  const footers = region.map((x) => ({ i: x.i, items: BENIGN_HINT.test(x.l) ? null : footerItems(x.l) })).filter((x) => x.items !== null) as { i: number; items: string[] }[];
  const dialogFooters = footers.filter((f) => f.items.some((it) => it !== "esc to interrupt"));
  const footerHas = (s: string) => dialogFooters.some((f) => f.items.includes(s));

  const signs = {
    trust: joined.includes("Quick safety check: Is this a project you created or one you trust?"),
    bypass: joined.includes("WARNING: Claude Code running in Bypass Permissions mode"),
    exit: has(/^Background work is running$/),
    ask: has(/^Do you want to .{1,200}\?$/),
    // With text typed under a permission dialog its footer becomes this, and no option carries ❯.
    sendOrClear: has(/^Send or clear your message to answer\b/),
    numbered: region.some((x) => OPTION.test(x.l)),
    rewind: has(/^Restore the code and\/or conversation to the point before/),
    footer: dialogFooters.length > 0,
  };

  const kinds: PaneState[] = [];
  if (signs.trust) kinds.push("trust");
  if (signs.bypass) kinds.push("bypass");
  if (signs.exit) kinds.push("exit_dialog");
  if (signs.ask) kinds.push("permission");
  if (signs.rewind) kinds.push("overlay");
  const claimed = signs.trust || signs.bypass || signs.exit || signs.ask || signs.rewind;
  if (!claimed && signs.footer) {
    if (footerHas("enter to select") && footerHas("esc to cancel") && signs.numbered) kinds.push("question");
    else kinds.push("overlay");
  }
  const anySign = kinds.length > 0 || signs.footer || signs.sendOrClear;

  // Status area: the lines under the box. Only its BOTTOM line is read: it is
  // Claude Code's own (the mode line, with "esc to interrupt" when working, or
  // "paste again to expand"). Lines above it come from a `statusLine` setting
  // (arbitrary text: a branch name, a commit subject) or are known furniture;
  // they are never read for a mode, for "working" or for a dialog. The one
  // thing they can do: a line there that names a mode makes the pane unknown
  // (exactly one line may name a mode). Without a box only the last line counts.
  const statusLines = box ? L.slice(r2 + 1, n).filter((l) => l !== "" && !(STATUS_FURNITURE.test(l) && modesIn(l).length === 0)) : [last];
  const bottom = statusLines.length > 0 ? statusLines[statusLines.length - 1] : "";
  const modeAbove = statusLines.slice(0, -1).some((l) => modesIn(l).length > 0);
  const statusModes = modesIn(bottom);
  const working = /\besc to interrupt\b/.test(bottom);
  const queued = region.some((x) => /\bQueued · ctrl\+x ctrl\+s to send now\b/.test(x.l));

  if (anySign) {
    if (kinds.length !== 1) {
      if (signs.sendOrClear && kinds.length === 0) return UNKNOWN("a dialog with typed text under it, of no known kind");
      return UNKNOWN(kinds.length ? `contradictory dialog signs: ${kinds.join(", ")}` : "dialog-like lines that match no known dialog");
    }
    const k = kinds[0];
    // Only the dialog's own lines count for its options and pointer: from its first line on.
    // The ❯ of earlier prompts above it (history in the live area) is not its pointer (PROOF-2.4-fyre F).
    const from = (re: RegExp) => {
      const i = region.findIndex((x) => re.test(x.l));
      return i >= 0 ? region.slice(i) : region;
    };
    switch (k) {
      case "trust": {
        if (!footerHas("enter to confirm") || !footerHas("esc to cancel")) return UNKNOWN("trust text without its footer");
        const dlg = from(/^Accessing workspace:$|Quick safety check:/);
        const no = dlg.filter((x) => /^(❯\s*)?No, exit$/.test(x.l));
        const yes = dlg.filter((x) => /^(❯\s*)?Yes, I trust this folder$/.test(x.l));
        if (no.length !== 1 || yes.length !== 1) return UNKNOWN("trust options not found once each");
        const pointedLines = dlg.filter((x) => POINTED.test(x.l));
        if (pointedLines.length !== 1) return UNKNOWN("trust dialog without exactly one pointer");
        const pointer = POINTED.test(no[0].l) ? "no" : POINTED.test(yes[0].l) ? "yes" : "other";
        // The folder: exactly one non-empty line between "Accessing workspace:" and "Quick safety check".
        let folder: string | undefined;
        const a = region.findIndex((x) => /^Accessing workspace:$/.test(x.l));
        if (a >= 0) {
          const between: string[] = [];
          for (let j = a + 1; j < region.length && !/^Quick safety check:/.test(region[j].l); j++) if (region[j].l !== "") between.push(region[j].l);
          if (between.length === 1) folder = between[0];
        }
        return { state: "trust", mode: null, inputEmpty: false, detail: "trust: Quick safety check + enter to confirm", pointer, ...(folder !== undefined ? { folder } : {}) };
      }
      case "bypass": {
        const pointedLines = from(/^WARNING: Claude Code running in Bypass Permissions mode/).filter((x) => POINTED.test(x.l));
        const pointer = pointedLines.length !== 1 ? "other" : /No, exit$/.test(pointedLines[0].l) ? "no" : /Yes, I accept$/.test(pointedLines[0].l) ? "yes" : "other";
        return { state: "bypass", mode: null, inputEmpty: false, detail: "bypass: WARNING line", pointer };
      }
      case "exit_dialog": {
        if (!region.some((x) => /^(❯\s*)?1\.\s+Exit and stop tasks$/.test(x.l))) return UNKNOWN("exit dialog without its options");
        const stops: string[] = [];
        const start = region.findIndex((x) => /^The following will stop when you exit:?$/.test(x.l));
        if (start >= 0) {
          for (let j = start + 1; j < region.length && stops.length < 20; j++) {
            const l = region[j].l;
            if (OPTION.test(l) || footerItems(l)) break;
            if (l) stops.push(l.slice(0, 200));
          }
        }
        const pointedLines = from(/^Background work is running$/).filter((x) => POINTED.test(x.l));
        const pointer = pointedLines.length === 1 && /^❯\s*1\.\s+Exit and stop tasks$/.test(pointedLines[0].l) ? "yes" : "other";
        return { state: "exit_dialog", mode: null, inputEmpty: false, detail: "exit_dialog: Background work is running", stops, pointer };
      }
      case "permission":
        // Its options come after its question: a "❯ 1. Yes" in the history above does not count.
        if (!from(/^Do you want to .{1,200}\?$/).some((x) => OPTION.test(x.l)) || !(footerHas("esc to cancel") || signs.sendOrClear))
          return UNKNOWN("Do you want … ? without numbered options and an esc to cancel / Send or clear footer");
        return {
          state: "permission",
          mode: null,
          inputEmpty: false,
          detail: signs.sendOrClear ? "permission: Do you want … ? + numbered options + Send or clear (text typed under it)" : "permission: Do you want … ? + numbered options + esc to cancel",
        };
      case "question":
        return { state: "question", mode: null, inputEmpty: false, detail: "question: enter to select · esc to cancel + numbered list" };
      default:
        return { state: "overlay", mode: null, inputEmpty: false, detail: "overlay: key-hint footer or Rewind" };
    }
  }

  // ---- no dialog sign in the live region.
  if (box && modeAbove) return UNKNOWN("a mode named in the status area above its bottom line");
  if (box && bottom === "paste again to expand") {
    // After a long paste the status line is replaced; the box shows [Pasted text #N].
    const typed = boxText(rawLines.slice(r1 + 1, r2));
    if (/^\[Pasted text #\d+/.test(typed)) return { state: "idle", mode: null, inputEmpty: false, inputText: typed, detail: "idle: [Pasted text #N] in the box, paste again to expand under it" };
    return UNKNOWN("paste again to expand without a pasted-text box");
  }
  const statusOk = box && (statusModes.length === 1 || working);
  if (!statusOk) {
    if (working) return UNKNOWN("esc to interrupt without the input box above it");
    if (statusModes.length === 0) {
      // A slash-command list may be longer than the status area: look up to 15 lines up.
      for (let m2 = n - 2; m2 >= Math.max(1, n - 16); m2--) {
        if (!RULE.test(L[m2])) continue;
        const below = L.slice(m2 + 1, n).filter((l) => l !== "");
        if (!(below.length > 0 && below.every((l) => /^\/[a-z][a-z0-9:-]*(\s|$)/.test(l)))) break;
        let m1 = -1;
        for (let i = m2 - 1; i >= Math.max(0, m2 - 40); i--)
          if (TOP_RULE.test(L[i])) {
            m1 = i;
            break;
          }
        if (m1 < 0 || m2 - m1 < 2 || !BOX_POINTED.test(L[m1 + 1])) break;
        const typed = boxText(rawLines.slice(m1 + 1, m2));
        return { ...UNKNOWN("slash-command list below the input box"), slashMenu: true, ...(typed ? { inputText: typed } : {}) };
      }
    }
    return UNKNOWN(box ? "input box without a bottom status line naming one mode" : "no input box at the bottom");
  }

  if (statusModes.length > 1) return UNKNOWN("the bottom status line names more than one mode");
  const typed = boxText(rawLines.slice(r1 + 1, r2));
  const inputEmpty = typed === "";
  const mode = statusModes.length === 1 ? statusModes[0] : null;
  const base: Classification = working
    ? { state: "working", mode, inputEmpty, detail: "working: esc to interrupt on the bottom status line, input box above" }
    : { state: "idle", mode, inputEmpty, detail: "idle: ❯ input line between rules, bottom status line names one mode" };
  if (!inputEmpty) base.inputText = typed;
  if (queued) base.queued = true;
  return base;
}
