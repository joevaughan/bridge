# Phase 3: the review desk

Phase 3 lets an agent hand Joe a piece of work to judge, and lets him read
it, comment on it, change it and send a verdict back, without opening a
folder on a host. It is built in increments, each proven on a host before it
is merged, as Phase 2 was.

| Increment | What |
| --- | --- |
| **3.1** | Text review: submit, read, comment, edit, verdict, resubmit, diff |
| 3.2 | Audio review (waveform, regions, re-renders). Not specified yet |

The look was agreed in the mock-up (`ReviewText` artboard of the Bridge
design, 16 December 2026). `docs/PHASE2.md` sections 7 to 11 (the `ask` and
`report` tools) are the base: anything not said here works as `ask` does.

---

# Increment 3.1: text review

## Decisions (Joe, 18 December 2026)

| Question | Decision |
| --- | --- |
| First slice | Text review. Pilot: Quills & Swoon on fyre |
| What the desk does in the first cut | Verdict with a note; comments on passages; editing the text; diff against the last version |
| Who writes Joe's edits into the project | The agent. His edits return to the session and it updates its own files. The hub writes nothing on a host |
| While the agent waits | It waits, as with `ask`: its turn ends at two minutes and the verdict wakes it |

## Safety rules for 3.1

1. **The hub still changes nothing on a host.** A review carries text from a
   host to the hub and a result back to the session that asked. Nothing is
   written to a host's files by the hub, the host agent or the tool server.
2. **The tool server reads only what the agent names, and only inside the
   session's folder** (section 2.4). Until now it read no files at all.
3. **Only the host that submitted a review can fetch it.** As with questions,
   an id is visible only to its own host token. Host tokens never see reviews
   in `/api/sessions`, `/api/waiting` or the event stream beyond a count.
4. **Everything in a review is untrusted text** on the screen: shown as text
   or through the small renderer of section 4.3, never as HTML.
5. **Text never reaches a log.** Log lines carry ids, sizes and outcomes.
6. Tools stay opt-in per host (`"tools": true`, section 8.1 of Phase 2). A
   host with tools on gets the review tools with the next hooks install.

## 1. Words

- **Review:** one submission of one or more text files, with a title and what
  to check. It has one **verdict**.
- **Thread:** a first review and every later one that `revises` it. The
  reviews of a thread are its **versions**, numbered from 1 in the order
  submitted.
- **Submitted text:** a file's text as the agent sent it. Never changes.
- **Edited text:** Joe's changed copy of a submitted file, if he changed it.
- **Comment:** a note by Joe on a passage of one file of one version.

## 2. The tools (`hooks/bridge_mcp.py`)

Three tools join `report` and `ask`. They are listed only with tools on.

### 2.1 `submit_for_review`

Hand Joe text to review and **wait for his verdict**.

| Argument | |
| --- | --- |
| `title` | One line, at most 120 characters: what this is ("Chapter 4, second draft") |
| `ask` | What he should check, in plain words; at most 2000 characters |
| `files` | 1 to 10: `{"path": <path>, "label": <optional, a few words, at most 80 characters>}`. A path is absolute or relative to the session's folder |
| `revises` | Optional: the id of an earlier review of the same work. This submission becomes the next version of that thread |

- The server reads every file (section 2.4), posts the review, then
  long-polls for the verdict exactly as `ask` does: a progress notification
  every 25 s, the call goes to the background at two minutes, the model is
  told to stop and wait, and the verdict arrives by itself.
- Any file refused (section 2.4) fails the whole call before anything is
  sent, with a result that names the file and the reason, so the model can
  correct it.
- Result when the verdict arrives: section 2.5.
- Cancelled, input closed, hub unreachable: as `ask`, with these sentences.
  Unreachable: `The Bridge could not be reached, so nothing was submitted
  for review. Tell Joe in the conversation instead.` A hub that stops
  answering for 5 minutes after the review was accepted: `The Bridge stopped
  answering. Your review <id> is still recorded. Call review_result later to
  get the verdict.` (the review is NOT marked gone in this case).

### 2.2 `review_result`

`{"review": <optional id>}`. Returns at once. For a session that was closed
or restarted while a review waited: the waiting call never returned, so the
model may not know the id.

- With an id: the result of section 2.5 if there is a verdict, else `No
  verdict yet for review <id>.`
- With no id: the hub is asked for the reviews **of this host and this
  session's folder** whose verdict has not been delivered. Each one's result
  (section 2.5) is returned, oldest first, within the 60,000 characters;
  then, if any are still pending, `Still waiting for Joe: review <id>
  ("<title>"), …`. With nothing at all: `No review of this folder is waiting
  or has an uncollected verdict.`
- Fetching a verdict this way marks it delivered.

### 2.3 `review_file`

`{"review": <id>, "path": <path as submitted>, "from_line": <optional, from
1>, "max_lines": <optional, at most 2000, default 2000>}`. Returns Joe's
edited text of that file when he edited it, else says the file was not
edited. The first line of the result is `Lines <a> to <b> of <n> of Joe's
edited text of <path>:` and the text follows unchanged. For the agent to
take his version whole when a diff is awkward to apply.

### 2.4 Reading files: the host's rules

- The **session's folder** is `CLAUDE_PROJECT_DIR`, or the server's own
  working folder when that is unset: the same value sent as `cwd`.
- A path is resolved (symbolic links followed) and must then lie **inside
  the session's folder**, be a regular file, and not be inside a `.git`
  folder. Otherwise: refused, `outside_folder`, `not_a_file`.
- At most 10 files, 512 KB each, 2 MB together. Otherwise `too_large`,
  `too_many`.
- The bytes must be valid UTF-8 with no NUL byte: `not_text`. A leading byte
  order mark is dropped. Line endings are sent as they are and recorded
  (`"eol": "lf" | "crlf" | "mixed"`), so the screen and the diffs can ignore
  them and the agent's files keep theirs.
- The server sends each file's path **relative to the session's folder**
  with forward slashes, its SHA-256 (of the bytes read), its size and its
  text. The same file named twice is refused (`duplicate`).
- The server reads the files once, at submission. It writes nothing, ever.
- `mcp.log` gains one line per call: time, tool, outcome, file count and
  total bytes. Never a path's contents.

### 2.5 The result the model receives

Plain text, built by the server from the hub's answer, at most 60,000
characters:

```
Joe's verdict on review <id> ("<title>"), from the Bridge: APPROVED | CHANGES REQUESTED | REJECTED

His note:
<note, or "(none)">

His comments (<n>):
1. <path>, line <line>, on "<quote, at most 200 characters>":
   <comment text>
…

His edits:
<path>: he changed this file. Unified diff from your submitted text to his text:
<diff>
…
<path>: not edited.

What to do: <one of the three sentences below>
```

- Approved, no edits: `Nothing to apply. Carry on.`
- Any edits: `Apply his edits to your files exactly (review_file returns his
  full text of a file), then carry on.` If the verdict is `CHANGES
  REQUESTED`: `…then address his note and comments, and submit the new
  version with revises="<id>".`
- Changes requested, no edits: `Address his note and comments, then submit
  the new version with revises="<id>".`
- Rejected: `Joe rejected this. Tell him in the conversation what you will
  do next, and do not submit it again unless he asks; if he does, pass
  revises="<id>".` With edits, the sentence about applying them comes first.
  (Until the fyre proof of 18 December 2026 a rejection told the model to
  resubmit, as changes requested does.)
- For each edited file the server compares the file on disk **now** with the
  SHA-256 it submitted. If it differs, the file's line reads `<path>: he
  changed this file, and YOUR COPY HAS CHANGED since you submitted it. Merge
  his edits by hand; do not overwrite your newer work.`
- If the diffs do not fit in 60,000 characters, the largest are replaced by
  `<path>: he changed this file. The diff is too long to show; call
  review_file to read his text.`
- Joe's note and comments are text: control characters removed, as answers
  are in `ask`. Diffs are made by the server (`difflib.unified_diff`, 3 lines
  of context) from the submitted text it gets back from the hub and his
  edited text. Line endings: the diff is made on lines with endings removed.

### 2.6 Instructions given to the model

The server's `instructions` gain, within 1,400 characters in all: to use
`submit_for_review` when a piece of writing is ready for Joe to read and
judge (a chapter, a script, a document), not for code and not for questions;
to say in `ask` what he should check; after submitting, to stop and wait; to
apply his edits before anything else when they come back; to pass `revises`
when sending a new version of something he has already reviewed; and, when
picking up work in a folder where something was submitted earlier and no
verdict was seen, to call `review_result` first.

## 3. The hub

Exists only in sign-in mode (otherwise `{"state":"off"}`), as questions do.

### 3.1 Host endpoints (own host token, matching `X-Bridge-Host`)

- `POST /hooks/review`: `{"v":1, identity… (as `ask`), "id": <uuid made by
  the server>, "title", "ask", "revises": <id>|null, "files": [{"path",
  "label", "sha256", "bytes", "eol", "text"}]}` → `{"state":"pending","id",
  "version": <n>}` at once. Body limit 3 MB for this path only. Limits of
  section 2.4 re-checked (`400` with `{"error": <code>, "path"?}`). Posting
  the same `id` again is harmless. `revises` must name a review of the same
  host; an unknown one is ignored (the review starts a new thread) and the
  answer carries `"revises":"unknown"`. At most 20 submissions an hour per
  session (`429`).
- `GET /hooks/review/<id>`: held up to 50 s →
  `{"state":"pending"}` | `{"state":"answered", "title", "verdict":
  "approved"|"changes"|"rejected", "note", "comments": [{"path","line",
  "quote","text"}], "files": [{"path","sha256","edited": bool,
  "text": <submitted text, only when edited>, "edited_text": <only when
  edited>}]}` | `{"state":"gone","reason"}`. `?wait=0` answers at once (for
  `review_result`). Handing over `answered` marks it delivered.
- `GET /hooks/review/<id>/file?path=<path>` → `{"edited": bool,
  "edited_text"?}` for `review_file`.
- `POST /hooks/review/<id>/gone`.
- `GET /hooks/reviews?cwd=<the session's folder>&undelivered=1` → the
  reviews of this host whose `cwd` equals that folder and that are pending,
  or answered and not delivered: `{"items":[{"id","title","state"}]}`,
  oldest first, at most 20. For `review_result` with no id.
- **A pending review ends as `gone`** only when the server reports that the
  call was cancelled (`notifications/cancelled`), or when Joe dismisses it.
  Unlike a question, **neither silence, nor the server's input closing, nor
  `SessionEnd` ends it**: a review can wait for days, across restarts of
  the session and the hub. While no poll has arrived for 90 s the review is
  marked `"waiting": false` (nobody is waiting on the line) but stays open
  and answerable; the verdict is then kept until `review_result` or a new
  poll collects it. When the server's input closes it simply stops polling.

### 3.2 Storage

- `reviews`: id, thread (the id of the thread's first review), version,
  host, session_id, label, cwd, tool_use_id, agent_id, agent_type, title,
  ask, state (`pending` | `answered` | `gone`), reason, waiting, verdict,
  note, created_at, answered_at, answered_by, delivered_at.
- `review_files`: review, position, path, label, sha256, bytes, eol, text,
  edited_text (null until edited), edited_at.
- `review_comments`: id, review, path, start, end (character offsets in the
  **submitted** text, end exclusive), line (1-based, of `start`), quote (the
  submitted text from start to end, at most 200 characters stored), text (at
  most 2000 characters), created_at, updated_at, by.
- Kept 90 days from `created_at`, then pruned with their files and comments;
  a pending review is never pruned. A thread is pruned review by review.

### 3.3 A person's API (sign-in cookie; writes need `Origin` and the action header)

- `GET /api/reviews?state=pending|all&limit=&before=`: newest first, without
  text: `{"items":[{"id","thread","version","host","session_id","label",
  "project…" (as reports), "agent","title","ask","state","waiting","verdict",
  "files":[{"path","label","bytes","edited":bool}],"comments":<count>,
  "at","answered_at"}]}`.
- `GET /api/reviews/<id>`: the whole review: the fields above plus each
  file's `text`, `eol`, `edited_text`; `comments` in full; and `versions`:
  `[{"id","version","state","verdict","at"}]` for the thread, oldest first.
- `PUT /api/reviews/<id>/files/<position>` (`X-Bridge-Action: review`):
  `{"edited_text": <string>|null}`. Saves Joe's draft of that file as he
  types (the screen debounces); `null`, or text equal to the submitted text,
  clears it. At most 1 MB. Only while `pending` (`409` after).
- `POST /api/reviews/<id>/comments` (`X-Bridge-Action: review`):
  `{"path","start","end","text"}` → the comment. The hub checks the range
  against the submitted text and stores `line` and `quote` itself.
  `PUT /api/reviews/<id>/comments/<cid>` `{"text"}`; `DELETE` the same path.
  At most 200 comments a review. Only while `pending`.
- `POST /api/reviews/<id>/verdict` (`X-Bridge-Action: verdict`):
  `{"verdict":"approved"|"changes"|"rejected","note": <string, at most 4000>}`
  → `200`; `409` already answered; `410` gone. The verdict, the note, the
  comments and the edited texts are then fixed. The held poll is woken.
- `POST /api/reviews/<id>/dismiss` (`X-Bridge-Action: dismiss`): for a
  review nobody will answer (a test, a stale one). A pending review becomes
  `gone` with reason `dismissed`, and a waiting server is told so; its tool
  result is `Review <id> was closed on the Bridge without a verdict. Ask Joe
  in the conversation what to do with it.` Any review can be
  dismissed; it then leaves the lists but stays stored until pruned.
- Host tokens get `403` on all of these.

### 3.4 Sessions, counts, events

- A session gains, for a signed-in person only: `"review": {"id","title",
  "version","files": <count>,"agent","since","waiting"}` while one is
  pending (the oldest pending one when there are several, plus
  `"reviews_pending": <count>`).
- A session with a pending review counts as **needing you**, whatever its
  hook status says, as with a question. Host tokens see the count only.
- A pending review whose session is unknown, or whose `session_id` is null,
  is shown under its host, as such questions are.
- SSE, persons only: `review` `{"id","thread","version","session_id","host",
  "title","state"}` when one arrives, is answered, or goes.
- The timeline gains nothing in 3.1.
- Log lines: `review: <host> <id 8> v<n> <files> files <bytes> bytes
  session <id 8>`; `review verdict: <host> <id 8> <verdict> comments <n>
  edited <n> by <user>`; `review gone: …`. Never text, titles or paths.

## 4. The screen

### 4.1 On the Bridge

- A session with a pending review shows it on its card in the needs-you
  language: "For review", the title, "v2" when it is a later version, the
  number of files, and **Open review**. Enter opens it.
- A **Reviews** list sits beside Reports (a tab in the same panel: Reports |
  Reviews): pending first, then answered, newest first; each row: state
  (waiting for you, approved, changes requested, rejected), project · role ·
  host, title, version, time. A row opens the desk. Dismiss works as on
  report rows (two clicks).
- The header's waiting count includes pending reviews.

### 4.2 The desk

Opening a review takes the screen over (the map and lanes are hidden; **‹
Bridge** or Esc returns, and the address gains `#review=<id>` so a reload
comes back to it). As the mock-up:

- **Header:** back; project dot · project · role · host; the title; the
  thread's versions as buttons (`v1` `v2` …, the open one marked, each
  opens that version); a view switch **Read | Changes | Source**; when the
  review has more than one file, the files as tabs (label, else file name)
  with a mark on files that have comments or edits.
- **"… asks you to check"** box with the `ask` text.
- **The page:** the file's text on a paper-like page, serif, comfortable
  measure (about 70 characters), as the mock-up.
- **Side panel:** the comments of this file in order of place; the comment
  box; the verdict.

### 4.3 The three views

- **Read:** the text rendered for reading by a small renderer written for
  this: paragraphs, `#` headings, `*emphasis*`/`_emphasis_`, `**strong**`,
  `---`/`***` scene breaks, block quotes, hard line breaks. Nothing else is
  interpreted: no HTML, no links, no images; anything it does not know is
  shown as its characters. Files that are not `.md`/`.markdown` are shown as
  plain paragraphs. Every rendered character keeps its offset in the source,
  so a selection maps back exactly.
  - **Comment:** select text, type in the comment box, **Add comment**. The
    passage gets a dotted underline and a number; the comment appears in the
    side panel. Clicking either shows the other. Comments can be edited and
    deleted until the verdict is sent.
  - **Edit:** double-click (or Enter on) a paragraph to edit that
    paragraph's source in place; Esc or clicking away keeps the change.
    Changed passages show in amber.
- **Source:** the whole file as plain text in one editor, for larger edits.
  Same draft as Read: a change in one shows in the other.
- **Changes:** what is different, word by word, in the mock-up's language:
  - **Since v(n-1)** (only on a later version, and the default view when it
    opens): this version's submitted text against the previous version's
    submitted text for the file with the same path. Removed words struck in
    red, added words underlined in green. If Joe edited the previous
    version, a second choice **Against my v(n-1) edits** compares with his
    edited text instead, so he can see whether his edits were kept.
  - **My edits:** his draft against this version's submitted text, in amber.
  - The page stays readable: unchanged text is shown in full, not folded.
- Comments from earlier versions are listed under "On v1", "On v2" in the
  side panel, read-only, with their quote; they are not placed on the page.
- A comment whose passage Joe's own later edit has changed keeps its place
  by its offsets in the submitted text, which never change.

### 4.4 Drafts and the verdict

- Edits and comments are saved to the hub as they are made (edits debounced
  by about a second, flushed when leaving the desk). A small "Saved" /
  "Saving…" / "Not saved: <why>" state shows in the header. Closing the tab
  mid-review loses at most the last second.
- **Verdict:** an optional note, then **Approve** (reads **Approve with my
  edits** when there are any), **Request changes**, **Reject**. After a
  click the button row is replaced by "Sending to `<host>` in 5 s · **Undo**";
  the verdict is posted when the five seconds pass (or at once on leaving
  the desk), and Undo within them sends nothing. Then: "Approved. Sent to
  the session on `<host>`." or, when nobody is waiting on the line
  (`waiting: false`): "Approved. The session will get it when it next
  checks." `409`: "Already answered." `410`: "This review is no longer
  open."
- After the verdict the desk is read-only and shows what was sent.
- A review that is `gone` opens read-only with a line saying why.

### 4.5 Limits of the first cut (stated on the desk where it matters)

Text files only. No images, tables or links in Read. One reviewer. Two
submitted alternatives (the mock-up's "A · Quiet / B · Cliffhanger") are two
files in 3.1. Comments are Joe's only: an agent's or external reviewer's
comments on the text are not part of a submission yet.

## 5. Delivery for 3.1

Three parts built side by side against this text, in two pull requests as
in 2.2: the hub and the screen first (inert until a host's tool server
submits something), then the tools, which are not merged until proven on
fyre from their branch.

1. **Hub** (`hub/src`): storage, the endpoints of section 3, sessions,
   counts, events. Tests in `hub/src/review.test.ts` with a fake tool server
   and a fake browser, as `tools.test.ts`.
2. **Screen** (`hub/ui`): sections 4.1 to 4.4, against the dev stand-in hub
   (`hub/ui/dev/mock-hub.mjs`, which gains the review endpoints and a
   `review` scenario with a two-version thread of a chapter).
3. **Tools** (`hooks/`): the three tools and the reading rules, tests
   against a fake hub over real stdio.

Then one check of all three together off-host (real hub, real
`bridge_mcp.py` over stdio, a real browser), and **one proof on fyre** with
real Claude Code and the Quills & Swoon folder before it is merged:

- a chapter is submitted and appears on the session's card;
- a comment, an edit and "Request changes" reach the session; it applies
  the edit and addresses the comment;
- it resubmits with `revises`; the desk shows v2 and the changes since v1;
- "Approve" ends it; the agent carries on;
- a path outside the folder is refused; the tools raise no permission
  dialog;
- the session is closed while a review waits; Joe gives the verdict; a new
  session in the same folder collects it with `review_result` (no id).

## 6. As built (where 3.1 is more exact than the text above)

Checked together off-host on 18 December 2026: the real hub, the real
`bridge_mcp.py` over stdio and the built screen in headless Chromium (submit,
comment by mouse selection, edit, request changes, apply, resubmit with
`revises`, changes since v1, approve; dismissed while waiting; session closed
and the verdict collected by a new one; no text in any log; no CSP
violation).

- **Offsets.** A comment's `start` and `end` are UTF-16 code unit offsets
  into the submitted text exactly as sent (CRLF included), end exclusive,
  and may not split a surrogate pair. `line` counts `\n`.
- **Files.** `position` is 0-based and every file object carries it. A
  missing `label` is sent as `null`. The screen writes `edited_text` with
  the file's own line endings.
- **Answers.** Draft: `{"ok":true,"edited":bool}`. Comment: `201` with
  `{id,path,start,end,line,quote,text,created_at,updated_at,by}`; delete
  `{"ok":true}`. Verdict: `{"ok":true,"delivered":bool,"waiting":bool}`:
  `delivered` says a held poll took the verdict, and the screen's sentence
  goes by it. After a review is no longer pending: `409
  {"error":"not_pending","state"}`; a second verdict `409
  {"error":"already_answered"}`.
- **Errors (400):** `bad_range`, `bad_text`, `no_such_file`, `too_many`,
  `too_large`, `not_text`, `bad_verdict`. Too many submissions: `429
  {"error":"rate_limited"}`, and the tool says the Bridge is not taking more
  reviews for now.
- **Lists and reviews** carry `label`, `cwd` and the project fields sessions
  carry; a whole review adds `reason`, `note`, `answered_by`, `delivered`,
  `dismissed`. `GET /hooks/review/<id>/file` reports `edited` only after the
  verdict: before it, his edits are drafts. The SSE `review` event gains
  `"dismissed":true` on a dismiss.
- **Tools.** Sizes are binary (512 KiB, 2 MiB; the 3 MiB body is measured as
  encoded JSON). A path with a backslash in its relative form, a control
  character or more than 1,000 characters is refused as `outside_folder`.
  On Windows a different drive, a UNC path and a `\\?\` path are refused
  the same way, and paths compare without case. His note and comments keep
  their line breaks. `review_result` with no id returns as many verdicts as
  fit in 60,000 characters and says to call it again for the rest.
  `review_file` returns whole lines, never more than 60,000 characters. The
  server's `instructions` are 1,280 characters.
- **Screen.** A later version opens on Changes › Since v(n-1). Earlier
  versions' comments are listed as "On vN" and underlined only on their own
  version. A comment whose passage his own edit changed stays listed, with a
  line saying why it is not marked on the page. Removed text in Changes is
  shown as its source characters. Fonts: Literata is bundled (latin,
  latin-ext). New packages: `diff`, `@fontsource-variable/literata`.


## 7. Proven on fyre (18 December 2026)

`docs/PROOF-3.1-fyre.md`, Results: real Claude Code 2.1.352 on Windows.
Every tool step passed: five kinds of path outside the folder refused with
no permission dialog; Esc cancels a waiting review; a verdict 47 minutes
after the submit woke the session within a second, with no key pressed
(Claude Code moves the call to the background at 120 s and delivers the
result as a task notification); Joe's edit applied from the diff; a verdict
given after `/exit` collected by a new session with `review_result`. Not
exercised with real Claude Code: a comment (none was made).

Changed because of the proof:

- A pending review whose session has **ended** is shown by itself in Needs
  you. The hub still lists an ended session, but it has no card, so the
  review was counted and shown nowhere in the bar.
- **How to edit is said above the page**, and a pencil appears beside a
  paragraph under the pointer. Joe took Source for the only place to edit.
- The result of a **rejected** review no longer tells the model to resubmit
  (section 2.5).

Worth knowing: in a session in manual permission mode, applying Joe's edit
raises Claude Code's ordinary edit permission dialog, and so a permission
card on the Bridge.
