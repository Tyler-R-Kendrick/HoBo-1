# `@hobo/ui-widgets`

Dashboard records for the HoBo Claude app. A Claude app is a Claude artifact
installed as a desktop app from the Claude desktop app. The app reads HoBo
through the artifact runtime's `mcp` capability, and Claude composes
dashboards with its `sample` capability.

A `Dashboard` is a titled list of up to 24 widgets and up to 8 actions. Each `Widget` has a kind
(`status`, `count`, `timeseries`, `table` or `log`), a title, an optional grid
span and a `source`: the HoBo MCP observation tool it reads, such as
`monitoring-health`. Those tools return `hobo.observations/v1` pages and only
read.

A widget with a view ends with "Updated" and the local time the view was observed. A widget with no view yet reads "Loading" and is marked `aria-busy`. A `table` or `log`
whose view has no items reads "None reported", so an empty answer is not
mistaken for a page that is still loading.

`data-models/dashboard.cue` is the only definition of these rules.
`hobo-codegen` generates the types, validators and `parseDashboard` and
`parseWidget` from it into `src/_generated/`.

`bindDashboard(dashboard, servedTools)` takes a dashboard from `parseDashboard` and checks every
widget's source against the tools HoBo serves to this viewer, as the app's
`listTools()` returns them. The CUE schema only constrains a source's form.
Which observation tools exist, and which ones a viewer may read, are known
only to the running server, so the list is never copied here.

```ts
import { bindDashboard, parseDashboard } from "@hobo/ui-widgets";

const binding = bindDashboard(parseDashboard(composed), toolNames);
if (!binding.ok) showUnavailable(binding.unavailable);
```

## Claude composes, CUE decides

`createWidgetLibrary(views, onAction?)` registers three OpenUI components,
`Dashboard`, `Widget` and `ToolAction`. Their props come from the CUE JSON Schema (`schema.ts`, emitted because
`package.json` sets `"hobo": { "cueJsonSchema": true }`) through Zod's
`z.fromJSONSchema`, so the field list and constraints are never restated. That
is also why the CUE uses `strings.MinRunes(1)` and not `!=""`: Zod cannot convert
the `not` keyword. `library.prompt()` is what the app sends to Claude with the
artifact runtime's `sample`.

`composeDashboard(library, program, servedTools)` parses Claude's OpenUI Lang
answer. Any OpenUI error (an unknown component or a wrong type), an unfinished
program, a CUE violation, or a widget whose tool this viewer is not served makes
it return `{ ok: false, problems }`. Otherwise it returns the parsed
`Dashboard`, which the app can pin.

## Actions

A dashboard may also hold up to 8 `Action`s. Each names one HoBo MCP tool, a
short title, a `summary` that says in plain words what the call will do, and
an optional flat `input` of strings, numbers and booleans. In OpenUI Lang the
component is `ToolAction`, because OpenUI reserves `Action` for its own
action plans. `bindDashboard` checks action tools against the served tools,
like widget sources.

An action renders as a button and never calls anything itself. Pass
`onAction` as the second argument of `createWidgetLibrary` and the button
hands the parsed `Action` to the app, which asks the person to confirm before
it calls the tool. Without `onAction` the button is disabled.

Widgets draw a `WidgetView`: the headline, value, points or items that the app
derives from an observation page, with the time it was observed. Every value is
rendered as text, never as markup. A widget with no view yet shows which tool it
is waiting for.

Planning lives in HoBo Linear project P-HOBO-150.
