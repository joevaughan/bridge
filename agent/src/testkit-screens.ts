// Test-only: draws Claude Code 2.1.351 pane screens from the lines quoted in
// docs/SPIKE-2.3.md (the same lines as the reconstructed fixtures).
export type StandinState = "idle" | "working" | "permission" | "question" | "trust" | "bypass" | "exit_dialog" | "overlay" | "garbage";

export interface ScreenOpts {
  state: StandinState;
  mode: string; // default | acceptEdits | plan | auto | dontAsk
  box: string;
  cols: number;
  transcript: string[];
  queued: boolean;
  trustYes: boolean;
  /** A greyed suggestion in an empty box. */
  suggestion?: string;
}

const E = "\x1b";
const GREY = E + "[38;5;244m";
const FG = E + "[39m";

export const MODE_LINE: Record<string, string> = {
  default: "  ⏸ manual mode on · ? for shortcuts",
  acceptEdits: "  ⏵⏵ accept edits on (shift+tab to cycle)",
  plan: "  ⏸ plan mode on (shift+tab to cycle)",
  auto: "  ⏵⏵ auto mode on (shift+tab to cycle)",
  dontAsk: "  ⏵⏵ don't ask on (shift+tab to cycle)",
};

export function render(o: ScreenOpts): string[] {
  const rule = GREY + "─".repeat(Math.max(20, Math.min(o.cols, 200))) + FG;
  const head = ["╭────────────────────────────────╮", "│ ✻ Welcome to Claude Code!      │", "╰────────────────────────────────╯", "", ...o.transcript.slice(-8), ""];
  const boxLines = o.box ? o.box.split("\n").map((l, i) => (i === 0 ? "❯ " : "  ") + l) : ["❯ " + (o.suggestion ? E + "[2m" + o.suggestion + E + "[22m" : "")];
  const box = [rule, ...boxLines, rule];
  switch (o.state) {
    case "idle":
      return [...head, ...box, MODE_LINE[o.mode] ?? MODE_LINE.default];
    case "working":
      return [...head, E + "[38;5;174m✢ Harmonizing… (7s · ↓ 267 tokens)" + FG, ...(o.queued ? ["  Queued · ctrl+x ctrl+s to send now"] : []), "", ...box, (MODE_LINE[o.mode] ?? "").replace(/ · \? for shortcuts| \(shift\+tab to cycle\)/, "") + " · esc to interrupt"];
    case "permission":
      return [...head, rule, " Bash command", "", "   date > /tmp/bridge-standin.txt", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again for date commands", "   3. Yes, and switch to auto mode", "   4. No", "", " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel"];
    case "question":
      return [...head, rule, " ☐ Word", "", " Which word?", "", " ❯ 1. hello", "   2. world", "   3. Type something else", "", " ↑/↓ to navigate · enter to select · esc to cancel"];
    case "trust":
      return [rule, " Accessing workspace:", "", " " + process.cwd(), "", " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team).", "", (o.trustYes ? "   " : " ❯ ") + "No, exit", (o.trustYes ? " ❯ " : "   ") + "Yes, I trust this folder", "", " enter to confirm · esc to cancel"];
    case "bypass":
      return [rule, " WARNING: Claude Code running in Bypass Permissions mode", "", " ❯ No, exit", "   Yes, I accept", "", " enter to confirm · esc to cancel"];
    case "exit_dialog":
      return [...head, rule, " Background work is running", "", " The following will stop when you exit:", "   shell · sleep 60", "", " ❯ 1. Exit and stop tasks", "   2. Move to background and exit", "   3. Stay", "", " enter to confirm · esc to cancel"];
    case "overlay":
      return [...head, rule, " Rewind", "", " Restore the code and/or conversation to the point before…", "", " ❯ (current)", "", " enter to continue · esc to cancel"];
    default:
      return ["something that is not Claude Code", "$ "];
  }
}
