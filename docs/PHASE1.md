# The Bridge — Phase 1 ("Eyes") contract

Gate for the phase: **one view shows every session on every host.**

Phase 1 ships as four increments. Each is one pull request, deployable on
its own, and each later increment gets its detailed contract written before
it is built.

| Increment | What it adds | New exposure |
| --- | --- | --- |
| **1.1** Registry, timeline, the Bridge screen | Projects and workspaces from a registry; a timeline of what happened; the map-and-decisions screen from the approved mock-up | None: same data, same LAN-only access as Phase 0 |
| **1.2** Sign-in | HTTPS; Authentik sign-in for people; a token per host agent | Removes the open read API |
| **1.3** Host agent | A TypeScript daemon on fyre, pyra and feng: session inventory, transcripts, terminal attach to tmux | Transcripts and terminals, behind 1.2 |
| **1.4** agent-shell | A Bridge tab in the shell; shell-hosted terminals for sessions on fyre; per-host Node version reporting | — |

Everything below specifies **increment 1.1**. `docs/CONTRACT.md` (Phase 0)
stays in force; this file only adds to it.

## 1. Registry

The registry says which projects exist, which workspace each belongs to, its
colour, and which folders on which hosts belong to it. It lives in the
private GitHub repo `joevaughan/bridge-registry`, file `registry.yaml`:

```yaml
version: 1
workspaces:
  - id: drveoj
    name: DrVeoj
projects:
  - id: quills-and-swoon          # also matches the project part of a bridge-session label
    name: Quills & Swoon
    workspace: drveoj
    colour: "#B197FC"
    paths:
      - { host: fyre, path: 'E:\src\veoj\quills-and-swoon' }
```

Rules:

- `id`: `[a-z0-9][a-z0-9-]{0,39}`, unique. `colour`: `#RRGGBB`. `workspace`
  must name a workspace. `paths` may be empty or absent. In a path entry
  `host` is optional (absent = any host).
- **The order of `projects` is the order of slots on the map.** Reordering
  the file moves clusters; appending adds one at the end.
- Unknown keys are ignored, so later phases can add to the file.
- A registry that fails validation is rejected whole: the hub keeps the last
  good one and reports the error (section 1.3).

### 1.1 Where the hub reads it

| Env var | Meaning |
| --- | --- |
| `REGISTRY_FILE` | Path to a local `registry.yaml`. Re-read when its mtime changes (checked every 10 s). For development, tests and the demo. Wins over `REGISTRY_REPO`. |
| `REGISTRY_REPO` | `owner/repo`, e.g. `joevaughan/bridge-registry`. Fetched from the GitHub contents API (`Accept: application/vnd.github.raw+json`) at start and every 5 minutes, with `If-None-Match`. |
| `REGISTRY_TOKEN` | Token for a private repo (fine-grained, read-only *Contents* on that one repo). Never logged. |
| `REGISTRY_REF` | Branch or tag, default `main`. |
| `REGISTRY_PATH` | File path in the repo, default `registry.yaml`. |

With neither set there is no registry and every session is unregistered.
A failed fetch keeps the last good registry.

### 1.2 Resolving a session to a project

Done when a session is serialised, never stored, so editing the registry
re-homes existing sessions:

1. If the project part of the session's label equals a project `id` → that project.
2. Else the project with the **longest** `paths` entry that is a prefix of the
   session's `cwd`, among entries whose `host` is absent or equals the
   session's host. Matching is by whole path segments. Both `/` and `\` are
   separators. A path that starts with a drive letter or contains `\` is
   compared case-insensitively; any other path is case-sensitive. Trailing
   separators are ignored.
3. Else the session is **unregistered**.

Every Session object in every API response and SSE payload gains:

| Field | Registered | Unregistered |
| --- | --- | --- |
| `project_id` | the project id | `null` |
| `project_name` | the project's `name` | the Phase 0 `project` value |
| `workspace_id`, `workspace_name` | from the registry | `null` |
| `colour` | the project's colour | `null` |
| `slot` | zero-based index of the project in the registry | `null` |

The Phase 0 fields (`project`, `role`, …) are unchanged.

Sessions also gain `need_options`: for a need raised by `AskUserQuestion`,
the option labels of the first question (`tool_input.questions[0].options[].label`),
at most 4, each cut to 60 characters; otherwise `[]`. Persisted with the
other `need_*` fields and cleared with them.

### 1.3 `GET /api/registry`

```json
{
  "source": "file" | "github" | null,
  "loaded_at": "2026-12-16T13:00:00.000Z" | null,
  "error": null | "projects[3].colour: expected #RRGGBB",
  "workspaces": [{ "id": "drveoj", "name": "DrVeoj" }],
  "projects": [{ "id": "quills-and-swoon", "name": "Quills & Swoon",
                 "workspace": "drveoj", "colour": "#B197FC", "slot": 0 }]
}
```

`paths` are not returned. Same auth as the other read endpoints. When the
registry changes the hub sends SSE `event: registry` (data `{"loaded_at":…}`)
followed by a fresh `event: state`.

## 2. Timeline

The hub records one **transition** each time a session's status changes,
including its creation, in a new table
`transitions(id INTEGER PRIMARY KEY AUTOINCREMENT, ts, session_id, host, from_status, to_status, kind, summary)`.

| `kind` | When | `summary` (single line, at most 140 chars) |
| --- | --- | --- |
| `started` | a session is first seen, or revived after `ended` | empty |
| `working` | any status → `working` | the session's `last_prompt` |
| `asked` | → `needs_permission` or `needs_input` | the session's `detail` |
| `finished` | → `done` | the session's `detail` |
| `ended` | → `ended` by `SessionEnd` | the `end_reason` |
| `dismissed` | → `ended` by the dismiss endpoint | empty |

A change of need while the status stays the same is not a transition.
Transitions are pruned with events (14 days).

- `GET /api/timeline?limit=50&before=<id>` →
  `{"items":[Item…]}`, newest first, `limit` 1–200 (default 50), `before`
  an exclusive transition id for paging.
- `Item` = `{ "id", "ts", "kind", "from_status", "to_status", "summary",
  "session_id", "host", "project", "role", "project_id", "project_name",
  "colour" }` — the project fields resolved as in section 1.2 at read time,
  from the session row if it still exists, else `project_name` = `""`.
- SSE `event: timeline`, data = one `Item`, sent for every new transition.

## 3. The Bridge screen

The screen is the approved mock-up's main screen, driven by real data. It
replaces the Phase 0 page at `/`. The Phase 0 page stays available at
`/list/` (same files, moved) as the plain fallback.

### 3.1 Packaging

- Source in `hub/ui/`: its own `package.json`, TypeScript, Preact, Vite.
  `npm run build` writes `hub/ui/dist/`. `engines.node` and `.npmrc` follow
  the Node policy (`docs/CONTRACT.md` section 5).
- The hub serves `ui/dist` at `/` and the Phase 0 files at `/list/`.
  If `ui/dist` does not exist (a dev checkout that has not built the UI),
  `/` redirects to `/list/`.
- **No external requests.** Fonts (Inter, Space Grotesk, JetBrains Mono) are
  bundled from `@fontsource` packages and served by the hub.
- The Content-Security-Policy stays strict: as Phase 0 plus `font-src 'self'`.
  No inline scripts, no inline `style="…"` attributes in markup (styles set
  through the DOM style API and SVG presentation attributes are fine).
- Hashed asset files are served with a long cache lifetime; `index.html`
  with `no-cache`.

### 3.2 Layout (desktop first, 1280 px and wider; stacks below 1100 px)

Palette and type are those of Phase 0 section 1.5, which came from the mock-up.

- **Header.** Mark and "Bridge"; counts (blocking, your turn, working);
  one dot per host with how long ago it was heard; live/disconnected
  indicator; a link to `/list/`.
- **Map (left, the larger part).** An SVG.
  - A **YOU** beacon at the centre: amber ring while anything is waiting,
    green when all clear, with the line `N waiting, M blocking` or
    `All clear. Nothing is waiting on you.` beneath it.
  - One **cluster per registered project**, at the position given by its
    `slot` (positions are a pure function of slot index and project count, so
    the map is stable between visits). A cluster is a soft disc and dashed
    ring in the project's colour, with the project name and its hosts in the
    middle. A project with no open sessions is drawn dim, with no nodes.
  - Unregistered sessions share one neutral grey cluster named **Unsorted**,
    drawn only when it has sessions; its nodes are labelled with the Phase 0
    project name.
  - One **node per open session** (every status except `ended`), on the
    cluster's ring, labelled with its role (or `session` when it has none):

    | Status | Node | Tether to YOU |
    | --- | --- | --- |
    | `working` | filled in the project colour, slow breathing | none |
    | `ready` | hollow ring in the project colour | none |
    | `done` | hollow ring in the project colour | thin, dim, amber, static |
    | `needs_permission`, `needs_input` | filled amber with a pulsing ring | bright amber, flowing dashes |

    A session with subagents shows up to three small satellites and `+n`.
    Stale sessions are drawn like `ready`, at half opacity.
  - Hovering or focusing a node highlights its card or row on the right, and
    the reverse. Clicking a node scrolls its card into view.
- **Right column.**
  - **Needs you**: one large card per blocking session, oldest first:
    `project · role · host`, a pill `blocking · 12 min` that ticks, the
    headline (as Phase 0), the detail, and for a question its `need_options`
    as plain read-only chips under the line `Answer in the terminal`. No
    control may look like it answers the session: answering arrives in Phase 2.
    Foot of the card: the copyable `tmux attach -t '<label>'` hint (as
    Phase 0) and the two-click dismiss.
  - **Your turn**: compact cards for `done` sessions.
  - **Working**: single-line rows for `working` and `ready` sessions.
- **Ribbon (bottom of the map column).** The timeline for the last hour as
  chips, oldest left, newest right, auto-scrolled to the newest: time,
  project dot, and a phrase built from `kind`, role and `summary`. `asked`
  chips are amber. `working` items are shown only when they follow an
  `asked` or `finished` item for the same session (i.e. you answered).

### 3.3 Behaviour

- Data: `GET /api/registry`, `GET /api/timeline`, then `GET /api/events`
  (SSE: `state`, `timeline`, `registry`). Automatic reconnect with a visible
  disconnected state; elapsed times tick locally.
- **Motion means state.** Nothing animates unless something is working or
  waiting. `prefers-reduced-motion` turns all animation off.
- `document.title` shows the blocking count, as Phase 0.
- Keyboard: `j` / `k` move focus through the cards and rows; `c` copies the
  focused card's attach hint. Visible focus everywhere; real buttons and
  links; text contrast at least 4.5:1.
- All text from the API is rendered as text, never as HTML.

## 4. Tests and delivery for 1.1

- Hub: unit tests for registry validation and resolution (including Windows
  paths, longest-prefix, label match, a bad registry keeping the last good
  one), transitions and the timeline API, the new session fields, and static
  serving of `/`, `/list/` and the redirect when the UI is not built.
- UI: unit tests for the slot layout and the status-to-node mapping; the
  build passes; headless Chrome loads the built screen against the demo
  scenario with no console errors and no CSP violations.
- `hub/scripts/demo.mjs` is extended with a demo registry so the screen can
  be reviewed without touching real data.
- The image workflow builds and tests the UI, and the Dockerfile ships it.
