# @hobo/claude-app

HoBo's operator dashboard as a Claude app: an artifact page that a person can
install from the Claude desktop app. It reads HoBo through the artifact
runtime's `mcp` capability. Nothing here holds a credential: every call runs
with the viewer's own connector or local server.

## Where the data comes from

The page reads one server: `host:hobo-monitor`, which is
`hobo-mcp --monitor <project dir>` on the viewer's computer (see the CLI
README's monitoring section). It serves `monitoring-health`,
`monitoring-incidents` and `monitoring-releases` for that one project, only
reads, and needs no credentials. The page declares nothing else, so Claude's
access prompt lists one server and never a connector the viewer has not set
up.

`main.tsx` asks `mcp.listTools()` which of those tools the monitor serves.
`defaultDashboard(servedTools)` keeps only the widgets backed by a served
tool, and returns nothing when none is served; the page then shows how to
connect instead of empty cards. Each widget watches its tool with `watchTool`
and parses every answer with `parseObservationPage` from
`@hobo/mcp/observations`, so the page accepts only what the observation CUE
allows.

Each widget reports a `SourceStatus`, defined in
`data-models/source_status.cue`:

| State | Meaning |
| --- | --- |
| `connecting` | Watching the monitor, no answer yet. The card shows a loading bar. |
| `live` | Showing the monitor's latest page. `storedAtMs` is set when the runtime served it from its cache. |
| `stale` | The monitor failed for now. The last page stays on screen. |
| `denied` | The viewer has not allowed the call. The page is removed. |
| `unavailable` | The monitor is not running (`server_not_connected`) or the page may not call the tool (`not_in_manifest`). |
| `invalid` | The answer was not an observation page. |

When every widget is `unavailable`, the page replaces the grid with the setup
steps and a Check again button. Otherwise it shows at most one notice, for the
worst of `invalid`, `denied` and `stale`. When `claude.use("mcp")` resolves
`null`, the page asks to be opened in the Claude desktop app.

## Default view

`DEFAULT_DASHBOARD` is an OpenUI program for `@hobo/ui-widgets` titled
Overview: health, incidents and deployments, plus service levels, alerts and
logs for a monitor that serves them. `composeDashboard` checks the program
against CUE and the served tools before anything is watched.

## Layout

The header holds the HoBo title, Install app (outside the installed app) and
New dashboard (when `sample` resolves). New dashboard opens the composer;
it closes once Claude's layout is shown. The dashboard tabs appear only when
there is a pin or an unpinned composed dashboard, and the dashboard's own
heading is then visually hidden so the title is not shown twice.

## Composing dashboards with Claude

When `claude.use("sample")` resolves, New dashboard opens a box to ask for a
dashboard. Pressing Compose sends `library.prompt()` from `@hobo/ui-widgets`,
the names of the tools the viewer's servers serve, and the request to
`sample`. It calls only when the person presses the button. The answer must be
an OpenUI program. `composeDashboard` parses it against the widget catalog and
CUE, and refuses unknown components or tools the servers do not serve. The
page lists the problems and keeps the current dashboard. Widgets only read. A
dashboard may list up to 8 `ToolAction`s, and only for tools the servers serve.

A `not_granted` or `sampling_disabled` rejection hides the box. Other
rejections are parsed as a `SampleFailure` (`data-models/sample_failure.cue`)
and shown as a short note. The page never retries by itself.

## Actions

A `ToolAction` button never calls a tool by itself. Pressing it opens a dialog
with the action's title, summary, tool and input. Only Run calls
`mcp.callTool` on `host:hobo-monitor`, and only once: the button stays
disabled after the first press. It never retries, even a retryable failure,
since a write's outcome is then unknown. The answer is shown as text and
recorded as an `ActionOutcome` (`data-models/action_outcome.cue`): `done`,
`failed`, `declined` (the person declined the Claude app's own confirm) or
`unavailable` (the monitor is not running). Without `mcp.callTool` the buttons
are disabled.

## Pinned dashboards

With `db` and the viewer's `user.id()`, Pin this dashboard saves a
`PinnedDashboard` (`data-models/pinned_dashboard.cue`) to
`data/users/<id>/lists/dashboards/<pin id>`. That path is private to the
viewer. A `db` collection path needs an odd number of segments, so the list
sits under `lists/`. Pins are read back with `checkPinnedDashboard`, newest
first, and anything malformed is skipped. Opening a pin composes its program
again against the tools served now.

## Desktop app

`public/index.html` lists the desktop permissions the page uses in its
`claude-artifacts-manifest` tag: `notifications` and `menu-bar`. In the
installed app the page asks for both on a click. Once they are allowed, the
menu bar item shows deploy health: the worst tone of the `monitoring-health`
and `monitoring-releases` widgets. A notification fires for each new failing
row in `monitoring-releases` or `monitoring-incidents` after the first
reading, at most three at a time. The page draws its app icon from the
palette's `--ink` and `--paper` tokens.

The page follows the viewer's `data-theme` (light or dark) before the system
setting. Headings and buttons use Chewy (`src/chewy.woff2`, shipped with the
page); body text is system-ui. Buttons are ink-outlined stickers at least 44px
high with a visible focus ring.

Outside the installed app, `claude.use("desktop")` holds only `install`. When
`install.state()` reads `available`, the header offers Install app, and Open
app once it is installed. Both call Claude only on a click.

## Local setup

Register the monitor in the Claude desktop app (Settings, Developer, Edit
Config), with the project's absolute path, and restart Claude:

```json
{
  "mcpServers": {
    "hobo-monitor": { "command": "hobo-mcp", "args": ["--monitor", "/path/to/project"] }
  }
}
```

Run `hobo up` in that project so `monitoring-health` has a lease to report.
The page shows the same steps when the monitor is not running.

## Publishing

The page is published from `dist/page` as a Claude artifact. Its declaration
names `mcp` (the three monitoring tools on `host:hobo-monitor`), `sample`,
`db`, `user`, `desktop` and `ui` with `claims: "all"`. Declare a new
capability before publishing the code that uses it, and publish before
dropping one.

## Build

```bash
pnpm --filter @hobo/claude-app build
```

The page lands in `dist/page/` (`index.html`, `app.js`, `app.css`), ready to
publish as an artifact.

## Tests

```bash
pnpm --filter @hobo/claude-app exec vitest run
```

`contracts/observations.pact.json` records the connector behavior: a live
page, the monitor not running, a tool the page may not call, denial, keeping
the last page, and an invalid answer. `contracts/actions.pact.json` records
that an action calls the monitor once and never retries. `contracts/compose.pact.json` records how `sample` answers and
rejections turn into a dashboard, a hidden box or a note.
`contracts/pins.pact.json` records the `db` paths and records for listing,
pinning and unpinning.
