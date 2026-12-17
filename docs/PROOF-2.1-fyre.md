# Proof for Bridge 2.1 on fyre (Windows): decisions from cards

A brief for the Claude Code session on **fyre** that works in
`E:\src\joev\bridge`. Decisions are proven and on for pyra, feng and fawkes
(`docs/PROOF-2.1-pyra.md`, Results). fyre is off until this has been run,
because three things differ on Windows and none has been tried:

1. **`hooks\install.ps1` has never been run with the new flags.** It was
   written without PowerShell to hand.
2. **Windows stops a hook differently.** On pyra, a denial or Esc at the
   terminal sent the decide hook a SIGTERM, which it caught: it told the hub
   and the card cleared at once. Windows has no such signal to catch. The
   expected result is that the hook is simply killed, and the card clears
   when the hub notices no poll for 20 seconds. That is acceptable. A card
   that never clears, or a hook process that is left running, is not.
3. **Text encoding.** Paths and prompts here contain non-ASCII characters
   (Tinteán). The hook reads and writes UTF-8 explicitly; this checks it.

**This proof needs Joe twice over:** only a signed-in person can click a
card, and there is no tmux here, so Joe also types into the test session.
You install, watch the log and the processes, and tell Joe what to type and
what to click, one case at a time. Wait for him to say he has done it.

## Before you start

1. `git pull` in `E:\src\joev\bridge` (branch `main`). Read `hooks\README.md`,
   section "Decisions", and `docs\PHASE2.md`, increment 2.1, section 3.
2. `cd hooks` then `py -3 -m unittest discover -s tests`. Say how many tests
   ran and which fail. Some tests use POSIX signals or file modes: a failure
   that is only about that is a finding to report, not a reason to stop.
   A failure in the decision checks (section 3.3 of the contract) **is** a
   reason to stop.
3. `.\install.ps1 status` and keep the output: the `host`, `url` and token
   arguments are reused below.

## Install, on fyre only

```
cd E:\src\joev\bridge\hooks
.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token -Decisions on -SessionRules on -DecideUrl https://bridge.8ty20.net --dry-run
```

Read the dry run. It must change only: one new `PermissionRequest` hook
entry in `C:\Users\joev.8TY20\.claude\settings.json`, a new
`C:\Users\joev.8TY20\.config\bridge\hooks.json`, and `bridge_decide.py`
copied beside `bridge_post.py` in `C:\Users\joev.8TY20\.claude\bridge\`.
If the flags are not accepted, or it shows anything else, **stop and report
exactly what PowerShell printed**: that is finding number one. Otherwise run
it again without `--dry-run`, then `.\install.ps1 status`.

Report also: the command line the decide hook is registered with (it should
use the same Python launcher as the reporting hook), and who can read
`hooks.json` (`icacls`), since file modes mean nothing on Windows.

From this moment every Claude Code session on fyre, including you and the
agent-shell sessions, has the decide hook.

**To back out at any point:**
`.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token -Decisions off`
or, at once and without reinstalling, set `"decisions": false` in
`C:\Users\joev.8TY20\.config\bridge\hooks.json`.

## The test session

Joe starts a **separate** Claude Code in its own terminal (a Windows
Terminal tab, or agent-shell's "+ Session" with the label `bridge/proof`),
in a scratch folder, in manual permission mode:

```
mkdir C:\Temp\bridge-proof; cd C:\Temp\bridge-proof
$env:BRIDGE_LABEL = "bridge/proof"; claude --permission-mode manual
```

It appears on the Bridge as `bridge/proof` on fyre. You watch, per case:

- `C:\Users\joev.8TY20\.claude\bridge\decide.log` (one line per request);
- whether a decide hook process is alive, and for how long after the case:
  `Get-CimInstance Win32_Process -Filter "Name like 'py%'" | Where-Object CommandLine -like '*bridge_decide*' | Select-Object ProcessId, CreationDate`.

Find commands that prompt on Windows first (on pyra a plain `echo` did not;
`echo proof-N > outN.txt` and a `curl` did). Say which you used.

## Cases

| # | Joe types into the test session | Joe then | Record |
| --- | --- | --- | --- |
| 1 | A command that prompts, e.g. `Run exactly: echo proof-1 > out1.txt` | Clicks **Allow** on the card | Dialog closes by itself; file written; log `bridge-allowed`; hook process gone. |
| 2 | The same with `proof-2` | Clicks **Deny**, types a reason, **Send denial** | Claude quotes the reason; file not written; log `bridge-denied`. |
| 3 | A command whose card offers **Always allow `…` for this session** (on pyra: `echo proof-3 && curl -s -m 2 http://127.0.0.1:9/ ; true`) | Clicks that button, then asks for the identical command again | Second time: no dialog, no card. `settings.json` unchanged (compare `Get-FileHash` before and after). Log `bridge-allowed-always`. |
| 4 | "Use the AskUserQuestion tool to ask me whether I prefer red or blue (two options), then tell me what I chose." | Clicks **Blue** on the card | Claude says blue. Log `bridge-answered`. |
| 5 | "Use the AskUserQuestion tool to ask me: Is Tinteán spelled with a fada? (options: Tá, Níl), then tell me what I chose." | Clicks **Tá** on the card | **Encoding.** The card shows the question and options correctly, and Claude gets "Tá". Then `Run exactly: echo Tinteán > out5.txt`: the card shows the command correctly and Allow works. |
| 6 | A prompting command (`proof-6`) | Nothing on the Bridge. **Approves at the terminal.** | **Timing.** How long until the card clears (Joe counts), and until the hook process is gone? Log line? Expect `gone: answered_elsewhere` within a second or two. |
| 7 | A prompting command (`proof-7`) | Nothing on the Bridge. **Denies at the terminal.** | **The Windows question.** Does the hook get anything it can log (a `gone:` line), or is it killed silently (no line)? How long until the card clears: at once, or about 20 s? Is the hook process gone afterwards, or left running? |
| 8 | A prompting command (`proof-8`) | Nothing on the Bridge. **Presses Esc at the terminal.** | The same three questions as case 7. |
| 9 | A prompting command (`proof-9`), then closes the terminal tab while the dialog is open | Looks at the card | Does the card clear (20 s)? Is any `bridge_decide` process left behind? If one is, how long does it live (it should end within about a minute of its failed polls; say what you see)? |
| 10 | Sets `"decisions": false` in `hooks.json`, then a prompting command (`proof-10`) | Looks at the card | No Allow or Deny on the card; the dialog works at the terminal; log `refused: decisions off`. Set it back to `true`. |
| 11 | In **agent-shell**: a "+ Session" session (label `bridge/proof2`), a prompting command | Clicks **Allow** on the card | The same as case 1, inside agent-shell's own terminal. |

If a case cannot be run as written, say why and run the nearest thing that
answers its question. If anything decides a request that nobody decided, or
runs something other than what the card showed, **stop, back out (above),
and say so first**.

## Report

Write the results into this file under a new heading `## Results`, commit on
a branch and open a pull request against `main` of `joevaughan/bridge` (docs
only, plus any fix to `install.ps1` you had to make to get it to run: show
that fix clearly and keep it minimal). Do not push to `main`. Include:

1. Windows, PowerShell, Python and Claude Code versions; the status output
   after installing.
2. The unit-test result on Windows (count, and each failure with its reason).
3. The table: case, what happened, the `decide.log` line, pass or fail.
4. Direct answers to the three Windows questions at the top.
5. Anything surprising or that you could not determine.
6. A plain verdict, as your opinion: is it safe to leave decisions on for
   fyre? And whether you left them on or off.

Do not change `bridge_decide.py`, the hub or the contract. Problems go in
the report.

## Results

Run on fyre on 17 December 2026 by the Claude Code session in
`E:\src\joev\bridge`, with Joe at the test session and the Bridge.

**Scope.** Cases 1 to 7 were run. Cases 8 to 11 were **skipped on Joe's
decision**: they repeat what pyra already proved (`docs/PROOF-2.1-pyra.md`),
and case 7 had already answered the Windows question about how a hook is
stopped.

### 1. Versions and status

- Windows 11 Pro 26H2 (10.0.26300), PowerShell 7.6.11, Python 3.14.7
  (through `py -3`), Claude Code 2.1.351.
- `install.ps1` accepted `-Decisions on -SessionRules on -DecideUrl …` on
  the first try. **No fix to `install.ps1` was needed.**
- The dry run showed the three expected changes: a new `PermissionRequest`
  entry, a new `hooks.json`, and a copy of `bridge_decide.py`. It also
  showed `Would copy bridge_post.py`. That was not caused by this increment:
  fyre's installed copy dated from before commit 764792f, and the only
  difference was the wording of the 401/403 hint.
- The decide hook is registered with the same launcher as the reporting hook:
  `C:\WINDOWS\py.EXE -3 C:\Users\joev.8TY20\.claude\bridge\bridge_decide.py --host fyre --token-file C:\Users\joev.8TY20\.bridge-token --config C:\Users\joev.8TY20\.config\bridge\hooks.json`,
  with a time-out of 43200 s.
- `icacls` on `hooks.json` lists only `NT AUTHORITY\SYSTEM`,
  `BUILTIN\Administrators` and `OWNER RIGHTS`, all with full control,
  inherited from `%USERPROFILE%\.config\bridge`. No other user can read it.
- `status` after installing:

```
Bridge hooks: installed (12 handlers on 12 events)
  host:    fyre
  url:     http://fawkes.8ty20.net:8700/hooks/claude
  token:   file C:\Users\joev.8TY20\.bridge-token
  runs:    C:\WINDOWS\py.EXE -3 C:\Users\joev.8TY20\.claude\bridge\bridge_post.py
  end-to-end: ok: hub accepted a test event (HTTP 200)
hub http://fawkes.8ty20.net:8700/healthz: reachable (HTTP 200)
decisions: on (C:\Users\joev.8TY20\.config\bridge\hooks.json)
session rules: on
decide url: https://bridge.8ty20.net
decide hook: registered on PermissionRequest (time-out 43200 s), runs C:\Users\joev.8TY20\.claude\bridge\bridge_decide.py
decide hub https://bridge.8ty20.net/healthz: reachable (HTTP 200); the token is exercised on the first real request
RESULT: OK. This host's events reach the hub.
```

(Three old `HTTP 401` lines from 16 December, labelled as earlier failures, are left out here.)

### 2. Unit tests on Windows

`py -3 -m unittest discover -s tests`: **126 ran, OK, 6 skipped, none
failed.** All the decision checks passed. The skipped tests:

- `test_sighup_mid_poll`: no SIGHUP on Windows;
- `test_sigint_mid_poll`, `test_sigterm_mid_poll` and
  `test_sigterm_with_the_hub_gone_still_exits_quietly`: POSIX signals;
- `test_symlink_target_is_written_through`: symlinks need privileges on Windows;
- `test_install_sh_passes_flags_through`: tests the `sh` wrapper.

The run also printed `ResourceWarning`s about unclosed `HTTPError` objects.
They are harmless noise.

### 3. Cases

Test session: `claude --permission-mode manual` in `C:\Temp\bridge-proof`,
label `bridge/proof`. On fyre Claude Code ran these commands with its
**PowerShell** tool, not Bash, so the log shows the tool name `PowerShell`.
`Run exactly: echo proof-N > outN.txt` prompted every time.

| # | What happened | `decide.log` | Result |
| --- | --- | --- | --- |
| 1 | Joe clicked Allow on the card. The terminal dialog closed by itself, `out1.txt` = `proof-1`, and no hook process was left. | `PowerShell bridge-allowed` | pass |
| 2 | Joe clicked Deny with a reason. Claude quoted the reason, `out2.txt` was not written, and no hook process was left. | `PowerShell bridge-denied` | pass |
| 3 | `curl.exe -s -m 2 http://127.0.0.1:9/; echo proof-3`: the card offered the session rule as expected, and Joe clicked it. The identical command a second time ran with no dialog and no card. The `settings.json` hash was the same before and after, and no project `.claude` folder was created. | `PowerShell bridge-allowed-always` | pass |
| 4 | Red or blue: Joe clicked Blue on the card, and Claude said blue. | `AskUserQuestion bridge-answered` | pass |
| 5 | The Tinteán question showed correctly on the card, and Claude got "Tá". Then `echo Tinteán > out5.txt`: the card showed the command correctly and Allow worked. The file's bytes are `54 69 6E 74 65 C3 A1 6E 0D 0A`, which is "Tinteán" in correct UTF-8. | `AskUserQuestion bridge-answered`, `PowerShell bridge-allowed` | pass |
| 6 | Approved at the terminal. The card cleared about 1 s later (Joe's count). The hook processes ended 0.5 s after the log line, and `out6.txt` was written. | `PowerShell gone: answered_elsewhere` | pass |
| 7 | Denied at the terminal. **No log line.** Both hook processes (`py.exe` and its `python.exe` child) were gone at once (seen within 0.4 s). The card cleared after **about 30 s** (Joe's count). | none | pass (expected on Windows) |
| 8–11 | Skipped on Joe's decision (above). | | not run |

The process watcher polled every 0.4 s. For case 7 it recorded:
`09:13:25 START py.exe`, `START python.exe` (child of py.exe), then
`09:13:33 END` for both, together.

### 4. The three Windows questions

1. **`install.ps1` with the new flags:** it works as written. The flags were
   accepted, the dry run was correct, and the install and `status` were
   correct. No fix was needed.
2. **How Windows stops the hook:** as expected, the hook is killed
   silently. It writes no `gone:` line and does not tell the hub. Claude
   Code ends the whole process tree: the `py.exe` launcher and the
   `python.exe` it starts were both gone at once, and nothing was left
   running. The card cleared through the hub's no-poll rule after about
   30 s, not the 20 s the brief predicted. That is presumably 20 s of
   silence plus the hub's check interval. It still clears, so this
   passes, but the wait is longer than the contract text suggests.
   Answering at the terminal (case 6) still clears the card within about
   a second, because the hub sees the session move on.
3. **Encoding:** correct end to end. Non-ASCII text in a question, its
   options, the answer and a command all reached the card and came back
   intact (case 5).

### 5. Surprises and open points

- On Windows the hook runs as **two processes**, `py.exe` plus a
  `python.exe` child. Case 7 showed both are killed together. It was not
  checked whether closing the terminal tab while a request is open
  (case 9, not run) also ends both, so that is still open.
- The tool is `PowerShell` here, not `Bash`. The pyra case texts mention
  Bash, but the hook and the card handled `PowerShell` the same way.
- A denial at the terminal leaves no trace in `decide.log` on Windows. A
  `gone:` line would only appear if the hook could catch the stop, and on
  Windows it cannot.
- Cases 8 (Esc), 9 (tab closed), 10 (`"decisions": false`) and 11
  (agent-shell) were not run on fyre.

### 6. Verdict

In my opinion it is **safe to leave decisions on for fyre**. Every decision
taken on a card did exactly what was clicked. Nothing was decided that
nobody decided. The terminal stayed in charge throughout. No hook process
was ever left running, and the settings file was never written by a
session rule. The only Windows difference is a slower card clear (about
30 s) after a denial at the terminal, which is cosmetic.

**Decisions and session rules are left on for fyre.**
