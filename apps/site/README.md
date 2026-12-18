# HoBo site

The GitHub Pages site for HoBo: landing page, developer docs, and agent docs, served at
<https://hobo-labs.github.io/HoBo/>.

Built with [Astro](https://astro.build) in static output mode — no client-side framework.
Release verification probes the latest GitHub Pages build and succeeds only when
it is built for the current `gh-pages` head, so a stale live site cannot qualify
a new release.
Astro prerenders the documentation. The homepage adds the Ridgeline walk and a local routing simulation.
## Hosting Examples

GitHub Pages serves the picker, browser runtimes and GitHub App callback. The
desktop companion handles provider operations that require a trusted server.
Run `pnpm --dir apps/site build` to include it in the download. Only set
`PUBLIC_HOBO_LIVE_URL` to an HTTPS service that you control.

For a protected server, run `pnpm --dir apps/site examples:edge` after building.
Serve `build/edge/client` as static assets and route `/api/live/*` to the
Worker entry in `build/edge/server/index.js`. Bind the static asset handler as
`ASSETS` and provide the host's owner store session as `receipts`. Its
`resolve("owner://HOBO_RECEIPT_KEY")` must return a stable random secret
with at least 256 bits of entropy encoded in hex. Rotating it invalidates
existing receipts. Restrict access to authorized users and rate-limit writes.
The Worker accepts only the example operations and checks the page origin.
An encrypted receipt in site storage restores each claim on reload until it
expires. Save the private claim links before clearing site storage.

Verify temporary accounts from the chosen server before enabling Cloudflare.
When the host cannot provision an account, build with
`HOBO_CLOUDFLARE_HANDOFF=1` to redirect that step to the desktop companion.

The rules dialog offers a shared daily budget in cents for tests, model calls
and sandbox runs. The browser reserves a run's limit or a reviewed CI quote,
reconciles it with the returned price and holds the reservation on uncertain
outcomes. The counter resets at midnight UTC. Clearing site storage or
using another browser starts a separate counter. Providers determine the bill.

## Running and claiming apps

The `/examples/` routing diagram waits for a destination. The two quick trials
above it run independently of the diagram and its saved data. Selecting a browser preview
never publishes it. Select one or more compatible clouds to open the desktop
companion, approve each provider and publish. HoBo checks each copy before
offering to open it. Save each provider’s private claim link before stopping
the companion. Finish ownership transfer on that provider’s site.

| App | Browser preview | Cloudflare | Netlify Drop |
| --- | --- | --- | --- |
| To-do list | WIT component | Worker-hosted site | Static site |
| Welcome page | Personal greeting | Worker-hosted site | Static site |
| Packing assistant | On-device model with the same list | Worker-hosted site, on-device inference | Static site, on-device inference |
| Seat booking | Local workerd and two SQLite-backed objects | Shared Durable Objects | Unavailable |
| Camp checklist | Native Linux executable | Server-rendered WebAssembly | Client-rendered WebAssembly |

An optional encrypted snapshot can copy tasks to a new deployment. Its private
list link is separate from the claim link. Booking counts and packed items can
seed a public demo with explicit approval. These copies evolve independently.
The booking demo is shared and anyone with its public URL can reset the seats.

### Connect a repository once

Open **GitHub & keys** from any example. Install the private App on one test
repository. It needs read access to contents and write access to Actions.
Choose a repository once and switch examples. Set preferred clouds for apps,
then review and approve each publication. Temporary deployments and claim
links still work without GitHub. The App never claims a cloud account.

On Pages the connection lasts for this tab. To keep it across visits, start
in the downloaded companion before registering. On your own machine,
open **GitHub & keys → Unlock Infisical**. Use a dedicated private folder in
your HoBo owner store and a short-lived access token restricted to that
folder. Unlocking creates or restores the private App entry. If the folder
is empty, connect GitHub once. The token stays in companion memory.
Unlock the same folder on a later visit to reconnect. A Pages tab cannot
transfer its signing key to the companion.

Save model and sandbox keys under **Provider keys**. The companion checks
the installation and repository ID again before each use. A one-time key
overrides a saved key. Custom endpoints and hosted relays require their own
one-time keys. Disconnect locks the session. Disable a provider to remove
it from the shared enabled list. To revoke access, remove the installation,
revoke provider keys and identity trust at the source, and remove saved
entries in Infisical.

### Protected GitHub Actions jobs

The checkout demo needs no secrets or identity permissions. For a separate
trusted model or sandbox job, use the companion’s `node scripts/route.mjs`
with Node.js 22.18 or later. Pin and verify the companion before running it.
Only allow manual dispatch from protected `main` with a reviewer on the
`hobo-examples` environment. Grant only the trusted job `id-token: write`.
Do not run pull request code or accept user-supplied job inputs there.

1. Open **Use OIDC in GitHub Actions** on the connected repository. Use its
   numeric scope for the job. Configure each identity provider to verify
   GitHub’s issuer `https://token.actions.githubusercontent.com`, the exact
   audience, immutable owner and repository IDs, environment, workflow,
   event and ref. Enforce these restrictions in the provider’s trust policy.
   The runner checks claims locally before exchange. The provider verifies
   the signature and determines access.
2. For [OpenAI](https://developers.openai.com/api/docs/guides/workload-identity-federation/github-actions),
   map a service account to the audience `https://api.openai.com/v1`.
   For [Anthropic](https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions),
   use `https://api.anthropic.com`. The gateway exchanges a fresh assertion
   only when the budget and route choose that provider. A denied exchange
   stops the job.
3. For stored routes, configure a read-only Infisical identity with the
   audience `https://app.infisical.com` or `https://eu.infisical.com`.
   Restrict it to `HOBO_EX_<appId>_<installationId>_<repositoryId>_ENABLED`
   and specific approved provider entries with the same prefix. Never give
   jobs access to `HOBO_EXAMPLES_GITHUB_APP` or the entire folder. Keyless
   jobs use provider trust independently of the browser session. Revoke
   that trust separately when removing the App.
4. Pipe one JSON object from the trusted job to standard input. Keep
   configuration out of source control and logs. Supply `scope`, `kind`,
   `input` and one or both of the authorization options below. The job
   returns one result on standard output. Treat the result as private.

| Field | Contents |
| --- | --- |
| `scope` | The numeric scope shown under Connections |
| `kind` | `gateway` or `sandbox` |
| Gateway `input` | `{"prompt":"Name a fruit.","preference":"economy","cents":0.2}`. Optional `policy.routes` holds ordered pairs of `tag` and model `id`. |
| Sandbox `input` | `{"kind":"container","cents":1}`. Also accepts `vm` or `any`. |
| Direct `oidc` | An `openai` object with `identity_provider_id` and `service_account_id`, an `anthropic` object with `organization_id`, `federation_rule_id` and `workspace_id`, or both |
| `saved` and `store` | List of enabled provider IDs and an object with `region` (`us` or `eu`), `project`, `environment`, `folder` and machine `identity` |

Use only one sign-in method for each provider. Jobs never accept a passed
GitHub assertion or provider API key. Set provider spending limits too.

## Developer console

The expandable ship console uses a TypeScript client and
build-generated browser Component Model assets. The console is a three-board
strip: **Pool** (choose yards, inspect their imported modules in `defineStation`
and deploy the selected stations), **Ship** (app Bindle
source), **Live** (Preview ↔ Logs + claim URLs when anonymous deploys issue
them).

**Local only** selects Browser WASM alone. It loads the site's WIT runtime directly.
Switching back to Local only or reloading excludes previous provider stations,
including saved browser records with external endpoints or claim URLs. To add a
second yard, choose Cost-first multi or Active-passive and select it explicitly.
The preset keeps its replica limit even when you select All.

Temporary/agent station stamps (zero permanent API tokens) under `astro
dev`: Cloudflare `/api/cf-temp`, Lakebed `/api/lakebed-temp`,
Netlify `/api/provider-temp/netlify`
(`netlify deploy --allow-anonymous`), local yards `/api/provider-temp/:id`
→ same-origin `/api/anon/host/*`. Replay mocks:
`HOBO_LAKEBED_TEMP_MOCK=1 HOBO_NETLIFY_TEMP_MOCK=1`.
Temp APIs advertise `apiVersion: hobo-temp-v2` — kill stale `:4321` processes
if Deploy returns HTML. The Astro dev middleware adds the
`x-hobo-temporary-api` version header to the example catalog. Static preview and Pages omit it. Without that
header, the picker excludes same-origin temporary APIs, even on a static
localhost server. An explicit station broker can still provide Cloudflare.
Vercel is not an Examples yard: it has no anonymous temporary deployment API,
and the Examples never fall back to an authenticated CLI login. Provider requests
keep permanent credentials out of each child or API call without deleting the
server process environment, so concurrent account-backed work is unaffected.
Railway is not an OOB yard. Matching-honest native ports live in
`src/lib/examples/target-capability-packs.ts`. Multi-host selections show
policy placement intent; they do not claim browser-side failover or state
mirroring.

The Examples console derives ownership terms from the app’s selected station
plan. Each target must match the app’s Yard, provider and deployed station.
Browser WASM runs for the current preview with no sponsor or claim. For
temporary stations, each issued claim has its own expiry. Missing or expired
terms require fresh stations. Matching a catalog recipe by resource kind
alone cannot establish ownership or cost. The site’s TypeScript projection
and Vitest cases use the existing station records without changing the
Protobuf, CUE or broker contracts.

Select a deployed station in Pool to open its current claim, even when
the app runs on a different station. The Live link follows the active
preview. Each new temporary provisioning request has a distinct station ID.
Late responses for another request or destination are rejected. Claim URLs
stay out of the terminal. Save a temporary claim link before switching hosts
or reloading. Expiry disables deployment until the owner refreshes the pool.

Site parsers and scripts share `src/lib/json-inspect.ts` for JSON I/O boundaries
so anti-slop oxlint (`pnpm exec oxlint --deny-warnings site`) stays green:
named `JsonValue`/`JsonObject` types, tag checks instead of `typeof`, and
validated values at input boundaries.

## Local Compose review

`src/lib/examples/compose-review.ts` reads a Compose JSON export in memory.
It accepts up to 256 KiB of UTF-8 text and 1–64 services. It never reads files,
runs commands, parses YAML or sends data. Only service names and links between
declared services survive as free text. Keep secrets out of service names. Service
options are read as named fields of the parsed service, never by computed key.

The reader infers roles from common names and images. Port lists group container
targets by number across protocols. A published port can still be restricted to
the host. Persistent mount counts include anonymous volumes. External networks,
custom storage drivers, bind mounts, cycles and unsupported mappings need
separate review. Check project and service blockers together before planning a
move. A clean inventory does not establish that the app can deploy or that its
data will transfer.

## Try an app in your browser

On `/examples/`, choose **Try Hello World** or **Try the list**. Each button opens a
separate sandboxed browser station with the same digest-verified WebAssembly
guest used by the deployment console. Enter a name or task, then press Enter.
Press Space on a task to change its status without moving keyboard focus.
Reset the app or reload the page to
clear its memory. Retry stays in the browser even when a runtime asset is
missing. Trials leave saved stations and cloud destinations untouched.

Open **Developer console** to inspect the station pool,
source and live preview. The trial and advanced console use the same catalog,
placement policy and WIT invoke contract. Run `pnpm -C apps/site examples:verify-dist`
after building to exercise the static artifact. The check drives both apps by
keyboard with browser storage blocked, retries a missing WebAssembly download
and verifies that resetting the list preserves the separate greeting.
Opening **GitHub & keys** and closing it with Escape preserves both browser
trials and returns keyboard focus to the button.
The trial requires a unique catalog entry for the selected app. Unit tests
exercise all 256 combinations of identity, placement and policy guards across
the two supported trials. The page and the manifest must reference the same guest
source digest. If they differ, rebuild the site and its browser runtime together.

Run `pnpm -C apps/site typecheck` for TypeScript and Astro. Run
`pnpm -C apps/site test` to check generated Protobuf definitions, vet
CUE and exercise the WIT contract. The consumer tests in
`src/lib/examples/runtime/browser-station.test.ts` invoke the greeting
and task guests and check their status codes and response bodies. The
rendered test waits for the failed download message before pressing Enter
because two consecutive failures can both display **Try again**.

## Working on the site

Site tests load native app modules and may compile TypeScript. Their bounded
timeout follows `HOBO_TEST_TIMEOUT` (10 seconds by default), matching the other
owning-package lanes; broader affected checks can supply a larger machine budget.

From the repository root, build the site and its workspace dependencies once before starting
the dev server. The site reads the apps and Yard modules in `@hobo/example-try-site` while
it builds the Examples catalog. Turbo builds the provider packages those modules import
before Astro renders the pages.

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='@hobo/site...'  # writes apps/site/dist/
pnpm --filter @hobo/site dev        # http://localhost:4321/HoBo/
pnpm --filter @hobo/site preview    # serve the built dist/
pnpm --filter @hobo/site typecheck  # check Astro templates and TypeScript scripts
pnpm --filter @hobo/site codegen    # regenerate protobuf TS and vet CUE
```


## Visual system

The site uses the HoBo Rubberhose identity: thick ink, sticker shadows, title
cards, and light/dark inversion. The implemented tokens are in
`src/styles/global.css`; the independent reviewed authority is
`scripts/checks/visual-token-contract.json`. Run `pnpm run design:lint` from the
repository root to execute `scripts/checks/visual-tokens.mts`, which discovers
every web UI project, checks the site and connection UI contrast matrices and
all registered palettes, and refuses a missing contract or a missing, empty, or
unreadable palette. Run the affected package's design-lint and rendered-surface
tests for UI changes; raw CSS output is not its own approval.

## Layout

| Path | What it is |
|---|---|
| `src/pages/index.astro` | The landing page. |
| `src/pages/examples/` | Static Examples ship console and generated example catalog endpoint. |
| `src/components/TrailStage.astro` | Ridgeline, the request simulator, code excerpts and quickstart. |
| `src/lib/stage/` | Scroll position, Bo’s walk, weather, motion preferences and request simulation. |
| `src/assets/` | Ridgeline SVGs, Bo WebP images and the Chewy WOFF2 font. |
| `src/styles/trail.css` | The Ridgeline layout and motion, loaded only on the homepage. |
| `src/components/BoIdle.astro` | Bo standing about — rest, bounce and blink (see below). |
| `src/pages/{guide,primitives,testing,reference,crew,roles,agents}/**/*.md` | Docs pages; frontmatter picks the `Docs.astro` layout. Sections: Guide, Primitives, **Testing**, **Reference**, **Crew**, Roles/Agents. |
| `src/nav.ts` | Single source of truth for header + sidebar navigation (all sections). |
| `src/layouts/` | `Base.astro` (head/header/footer/theme) and `Docs.astro` (sidebar + prose). |
| `src/styles/global.css` | The whole design system: tokens, light/dark themes, components. |
| `public/llms.txt` | Machine-readable briefing for AI agents (mirrors the pattern HoBo itself designs for). |

## Conventions

- **Base path:** the site deploys under `/HoBo/`. Internal links in `.md` content are
  written absolute with the base (`/HoBo/guide/...`) because Astro does not rewrite
  markdown hrefs. `.astro` files use the `href()` helper from `src/lib/url.ts` instead.
  If the repo is renamed, update `base` in `astro.config.ts` and these links together.
- **Repository links** belong in site navigation and the footer. Link to
  github.com/Hobo-Labs/HoBo. Page content describes supported behavior directly.
- **Voice:** playful "homeward bound" theme — the guiding principle is continuous
  migration to the cheapest home that passes policy. Whimsy in the prose, precision in
  the tables and code.
- **Design language** follows HoBo’s black-and-white rubberhose illustrations.
  Use the shared ink and paper tokens. Keep the white outline around Bo and his
  original dark fill in both modes. Source art for the walk lives in `src/assets/`.
  The four original clouds still come from `public/parallax/clouds/`.
- **No new JS-family files:** repo policy (AGENTS.md) — config is `astro.config.ts`, not `.mjs`.
- **Single lockfile:** never add a `apps/site/pnpm-lock.yaml`; the architecture guard rejects
  nested lockfiles. Dependencies resolve through the root workspace lockfile.

## Ridgeline

Scroll down to walk from the trailhead to AWS, Cloudflare and the budget cap.
Scroll back to turn Bo around. The signs, numbered stops, and left and right arrow
keys also move between stops. The page uses native scrolling for touch, wheel,
Page Down and End. Ink follows the system light or dark setting until the reader
chooses day or night. The walk leads to the request simulator, the checkout code
and the quickstart. The page ends there. The Docs and Examples links open their
existing routes, which keep their own navigation and footer.

Old bookmarks still land on the related part of the walk. `#why` and `#compare`
reach the simulator, `#how`, `#vocabulary` and `#roles` reach the code examples, and
`#ai-native` and `#get-started` reach the quickstart. Save offline downloads a
self-contained copy of the interactive homepage. The linked docs and repository
still require a connection.

The routing example uses the estimates in `examples/try-site`. With a $5 cap,
the $8 Lambda qualifies while its $8 credit lasts. Remove the credit and the
$3 Worker wins. A $2 cap then stops the request. The simulator runs entirely
in the browser. The code viewer takes its excerpts from the example at build time.

Astro renders the signs, landmarks and reusable SVG scenery. The right walk
uses the original 36 frames in a WebP sprite sheet. The left walk composites the
bindle, body and front arm on one canvas, created on the first reverse trip.
The pause control remembers the choice on this device. Reduced motion takes
precedence. Sky traffic stops when the scene leaves the viewport or the tab is
hidden. The font license ships at `public/fonts/chewy-LICENSE.txt`.

After `pnpm --filter @hobo/site build`, run `pnpm --filter @hobo/site landing:verify-dist`.
The release check serves the built site under `/HoBo/` and exercises the walk,
keyboard and touch navigation, links, the offline copy, the request simulator,
motion settings, no-script fallback and resource budget. Set
`PLAYWRIGHT_CHROMIUM_PATH` to use an existing Chromium executable.

## Bo idling

`BoIdle.astro` renders Bo standing about, and every so often he blinks or moves. One
strip holds three independent states:

| Frames | State | |
|---|---|---|
| `0` | rest | the still pose, shown when nothing is playing |
| `1`–`10` | cycle | one move, which lands back on the rest pose |
| `11` | blink | eyes shut, on a body pose that matches rest |

**Two sheets share that contract**, so `variant` swaps the image and changes nothing
else:

| `variant` | Sheet | The cycle is |
|---|---|---|
| `idle` *(default)* | `public/parallax/bo-idle.png` | a hop — he is loitering |
| `stand` | `public/parallax/bo-stand.png` | a breath anchored at the feet, so he never leaves the ground |

Use `stand` where Bo should be present without asking for attention — the footer uses
it, beside the pre-release caveat, because a mascot doing tricks next to that sentence
undercuts it. Use `idle` where a hop is welcome.

The clips were picked by silhouette rather than by eye, which is what lets a clip start
or stop at any moment without a visible pop, and why the states can be triggered
independently instead of being locked into one long loop.

How closely alpha matches between rest and blink differs by sheet, and this file used to
claim — wrongly — that it was identical in general:

- `bo-idle` — **4618** differing alpha px. Its blink is a separate drawing, so the
  silhouette shifts slightly. Near enough not to pop; not identical.
- `bo-stand` — **0**. Its blink is derived from its own rest frame by editing the colour
  channel only, so the outline cannot drift by construction.

The original **1.78 / 6.38 / 7.55** unit figures are recorded as found from the source
animation. No tool in this repo computes them and they have not been reproduced — treat
them as provenance rather than as a check.

Each instance runs its own timer, so several Bos on a page drift apart rather than
blinking in unison. `<BoIdle still="rest" />` freezes him on one frame and never
animates; `prefers-reduced-motion` does the same. He sleeps while off screen or on a
hidden tab. Pass `label` for a Bo that should be announced, otherwise he is `aria-hidden`.

## Heading anchors

Every `h2`/`h3`/`h4` in `.prose` gets an `id` and a `#` link, via `rehype-slug`
and `rehype-autolink-headings` (wired in `astro.config.ts`).

This was a real gap, not a nicety: before it, **no docs page could be
deep-linked**. `scroll-padding-top` was already set in `global.css` for anchors
that did not exist, and the homepage linked to
`/primitives/bindles/#greenfield-declare-the-bindle-generate-the-code`, which
silently resolved to nothing.

The `#` is hidden until the heading is hovered or the anchor is focused, and it
occupies no layout when hidden — the heading's silhouette never shifts. It is
never `display: none`, so a keyboard user can still reach it.

## Publishing

The site is published by pushing the built output to the **`gh-pages` branch**,
which GitHub Pages serves ("Deploy from a branch"). Two things push it:

- **The release workflow**, after every green `main` push. Its `release-pages-gate`
  job compares the commit `gh-pages` names (`deploy: <sha>`) with the commit under
  release and publishes when the site is behind and a release path (`apps/site/**` among
  them) changed in between. Because it asks what is *published* rather than what the
  triggering commit touched, a deploy that failed or was skipped is retried by the
  next green run; it never publishes a commit older than the one already live. The
  decision lives in `scripts/lib/release-pages-stale.mts`: it publishes when there
  is no `gh-pages` branch, when its commit names no source sha or one outside this
  commit's history, and when GitHub's compare lists more than 300 changed files
  (the endpoint's limit, so no path can be ruled out); a renamed file counts under
  both its old and new path. To
  publish `main` without waiting for a push, run the **HoBo release** workflow from
  `main` with **`publish_pages`** ticked.
- **`pnpm run site:deploy`**, by hand, below.

Both paths deliver the site through HoBo CD: the exact tree is recorded as
`hobo-release-pages` Freight (a `hobo.static-site-tree/v1` index plus its file
blobs in the HoBo artifact store) and promoted `hobo-release/pages-candidate` ->
`hobo-release/pages-stable` through `hobo deploy` (`node scripts/release/deploy-site.mts
--release-freight apps/site/dist` in the workflow). The candidate Camp's realizer,
`@hobo/cloud-github`, publishes `gh-pages` itself: one commit `deploy: <sha>`
on the observed head, moved by compare-and-swap with `GITHUB_TOKEN` (by hand too).
The journal lives in `HOBO_RELEASE_CD_HOME` (by hand: `HOBO_HOME`, default
`~/.hobo`), and the `hobo` package must be built. Rollout verification probes
`api.github.com/repos/<owner>/<repo>/pages/builds/latest` on the same egress
path as the GitHub realizer. The release transport returns success only when
that build has status `built` and its commit matches `object.sha` from
`git/ref/heads/gh-pages`; pending, stale, malformed, and failed observations
return 404. Both API reads stay below 64 KiB, with `Authorization` omitted when
`GITHUB_TOKEN` is absent; the same build validation applies either way. Pages rollout
convergence allows 14 minutes for the GitHub Pages build; the five-minute
verification window starts after convergence. The release workflow drives
promotion for about that combined budget — the drive spans the 14-minute
progress deadline, the subsequent five-minute verification window, and one poll
interval (572 passes at two seconds, not a doubled 28-minute loop) — and logs
`release-pages:` lines to stderr when it records, promotes, and while it polls
(about every 30 seconds). Every pages record, promote and drive call races
`HOBO_RELEASE_PAGES_WALL_BUDGET_MS` (default and maximum: 20 minutes, under the
step's 21-minute timeout), so an overrun exits with a
`release-promotion-timeout` verdict instead of sitting silent until the step is
cancelled.
See [release channels](../cli/CD.md#hobo-releases-through-hobo-cd).

The `gh-pages` commit message identifies the source revision that was published.
For a pull request, run the local checks and the ready-state Pages build before
entering the merge queue. [Repository workflow](../../AGENTS.md)

```sh
GITHUB_TOKEN=... pnpm run site:deploy  # build deps + site, verify dist, publish
pnpm run site:deploy -- --dry-run      # same, but stop before publishing
```

The deploy script requires a clean `apps/site/` tree so the published commit identifies
the source revision. It stages the verified build in a temporary directory and passes
it to the Pages realizer. [Deploy script](../../scripts/release/deploy-site.mts)

The build generates the Examples catalog and real browser WIT component assets
from `examples/try-site/apps/` before Astro writes `apps/site/dist/`; do not hand-edit
the generated output. The Pages build runs the app previews locally. Publishing a cloud copy uses
the companion, which keeps provider credentials and claim material off Pages.

Select the app icon to open the guide’s only Bindle picker.
The source swaps the app, the HoBo node opens its routing controls, and the
right-hand nodes change with the workload. Rebinding between web apps keeps
compatible destinations. Switching clears publishing consent and one-time keys.
The companion builds web or relay artifacts from the selected Bindle, and the
checkout job produces the downloadable Actions workflow.

Open **Edit rules** on the HoBo node to preview a policy and its cost.
Apply rules updates the diagram. Cancel or Escape discards the changes.
The panel never publishes a copy, sends a prompt, or starts a job.

App rules permit any approved copies, one cloud at a time, or a private
browser session. The demo has a fixed free budget. Sandbox rules can require
a container or a virtual machine. The sandbox compares one-minute estimates
and accepts up to four decimal places in cents. Without keys, the estimate
uses the published price list. Execution considers connected services only.

The LLM gateway routes each question to a provider and the model selected
on its card. Anthropic uses its [Messages API](https://platform.claude.com/docs/en/api/messages/create).
OpenAI uses its [Chat Completions API](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create).
Both default to their official hosts and use standard input and output rates
from [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)
and [OpenAI](https://developers.openai.com/api/docs/pricing) in `gateway/catalog.ts`.
OpenRouter and Vercel AI Gateway load searchable text models and prices
from their public catalogs. These lookups send no key or question.

Select a provider, choose a model, enter a limited key and press **Use model**.
Repeat for another provider to allow fallback. **Ask model** sends the request.
Without keys, you can compare prices. With keys, only connected providers
are eligible. **Edit rules** sets the preference and per-question budget.
HoBo prices the input byte count plus 256 tokens for formatting and up to
128 output tokens. Set account limits at the provider to cap actual spending.
The receipt identifies the responding model and distinguishes costs calculated
from token counts from reported charges.

A clear availability rejection can trigger another eligible route. Uncertain
responses stop the run. The browser, companion and authenticated Cloudflare
relay use the same planner and official URLs. One-time keys clear after each run.
Switching apps or hosts clears them too. The handoff carries only model IDs,
rules and the budget. The provider editor also supports compatible Anthropic
and OpenAI endpoints in the browser. Enter a trusted HTTPS URL or a loopback
server, its model ID and rates. Custom endpoints must permit browser requests
and cannot be passed to the companion or relay.

GitHub tests on Pages use a private GitHub App. Registration and installation
return to `examples/github/` on the current origin. Keep the original tab open.
A dedicated worker holds the non-exportable signing key in memory. Give the
App access to a test repository only. Disconnect clears this session. Delete
the App on GitHub to revoke access.

The free and 2¢ buttons estimate two minutes for a public repository.
Choose GitHub only or try Blacksmith first. Check route uses the selected
repository, runner rule and whole-cent budget.
Save the supplied workflow on the default branch and confirm Blacksmith is
installed for the organization before selecting it. Run test rechecks the
file and price before dispatch. Refresh status checks the run ID and job
label. The demo tests a sample checkout without checking out repository code.

Run `pnpm --dir apps/site examples:verify-dist` after building. It holds back
the first Linux frame to check control positions and intercepts registration
to check both return addresses without creating an App.
`scripts/test/build-browser-wit-componentize-integration.test.ts` runs this
production build once `@hobo/bindles` and
`@hobo/runtime-core` are all built, because the `examples/try-site/apps/` sources
import them.

Notes:

- `public/.nojekyll` ships in the build so Pages serves Astro's `_astro/` asset
  directory verbatim (Jekyll would otherwise drop underscore-prefixed paths).
- The push is `--force` on purpose: `gh-pages` is a build artifact with disposable
  single-commit history, never a source branch.
- One-time repo setting if Pages isn't already serving: **Settings → Pages →
  Source → Deploy from a branch → `gh-pages` / `(root)`**.
- **`examples/runtime/` WIT wasm ships with the deploy** so hello-world /
  todo-api run fully in-page on Pages (in-page `browser-wasm` station, no
  same-origin API needed). The deploy refuses to publish if the runtime is
  missing from the build. The old "Pages builds fail / hang on the wasm"
  belief traced to runner starvation on 2026-08-06 (jobs cancelled at 15m
  with no runner assigned), not payload size — and a failed branch build
  keeps the previous deployment live. `HOBO_PAGES_STRIP_WIT=1` restores the
  strip as an escape hatch.
- The deployed runtime is `station.js`, `station.core.wasm`, and
  `manifest.json` only. The page never loaded the componentized
  `station.component.wasm`; it fetched the 12 MB file just to check its
  digest. The build now records that digest as `componentDigest` in the
  manifest and leaves the file out, which took `dist/` from 35 MB to 23 MB.
  Running `wasm-opt -Oz` on `station.core.wasm` saved 3.8% of the raw bytes,
  made the gzipped size slightly larger, and added 90 s to the build, so the
  runtime build does not run it.
- **`pnpm --filter @hobo/site run examples:verify-dist`** serves `dist/` over
  plain static HTTP and drives the console end-to-end in a real browser
  (catalog → pool → ship → live WIT invoke). It simulates a failed WebAssembly
  download, checks that no host frame remains, then retries and expects one
  live host. It rejects any broker or provider request or HTTP 404 in the
  local flow. `site:deploy` runs it before
  every publish, then `landing:verify-dist`, which checks every landing-trail
  stop at laptop and phone sizes; `HOBO_SKIP_DIST_VERIFY=1` skips both.
- `site:deploy` first builds the site's workspace dependencies
  (`turbo run build --filter @hobo/site^...`), since the Examples catalog imports
  them through their built `dist/`.
- To provision webernetes/lakebed stations for the Pool, start the optional
  local bridge with `pnpm --filter @hobo/site run examples:bridge`, then open
  `/HoBo/examples/?bridge=http://127.0.0.1:8787`. Choose a multi-host preset and
  explicitly select Webernetes or Lakebed. Deployment checks the configured
  bridge directly. If that station fails, the browser station remains usable.

Pages freshness checks compare changes since the deployed commit against the site workflow’s sparse checkout and materialized inputs, including shared packages, docs, and examples. Unknown checkout configuration triggers a deploy.

## App directory

The first published listing in `src/lib/examples/directory-source.ts` supplies the featured application on `/HoBo/examples/` and the first result on `/HoBo/apps/`. The shared app page renders each guide’s first task and any disclosures. The directory JSON excludes this presentation copy. Self-hosted listings link to the pinned upstream revision for reference. Keep deployment actions unavailable until the application Bindle has been verified through `hobo up`. The static page cannot start a server, open an installation from a query parameter or verify a hosting offer.

The app directory CUE schema constrains repository paths to a single owner and project. The catalog supplies the reviewed repository and commit for each handoff. Run `pnpm -C apps/site codegen:check` for schema drift and `pnpm -C apps/site test` for the directory and review rules. Use `apps:verify-dist` to check disclosures, keyboard navigation, version links and network isolation. Check each application’s deployment independently.

`/HoBo/apps/index.json` serves the versioned public app directory. The build projects reviewed entries from the Examples catalog into the generated AppDirectory shape. Keep the actual application source in the Examples runtime. Set a source's `meta.json` visibility to `private` or its `retired` flag to true to exclude it before reading its code, topology or handlers. Legacy examples default to public. A self-hosting guide alone conveys no runtime support.

To contribute a browser example, start from
[`examples/try-site/apps/hello-world`](../../examples/try-site/apps/hello-world).
Rename the directory and update `meta.id` and `meta.sourcePath` to match.
Review the declared resources, first useful action, health check and how a
user resets the app. Run `pnpm --filter @hobo/site examples:validate` after
building site dependencies. This checks public metadata and descriptor
versions without evaluating the application files. Run the site tests and
the try-site tests for runtime and reset evidence. Reviewed evidence is
recorded separately from author metadata.

The directory uses the same WIT station as the Examples guide. A directory trial starts without restored tasks. It never sends the task list to the parent page for saving. A new frame starts with empty state. Runtime redirects or a changed source digest block startup.

Browser evidence in `src/lib/examples/directory-source.ts` binds one example ID, repository revision, SHA-256 of its serialized catalog entry and a browser target. Retest start, first useful interaction and reset on a fresh build before renewing a record. The trial expires after 30 UTC days, including its test date. Changes disable only the affected listing's trial. Recipe IDs indicate compatible primitives and carry no deployment guarantee.

Run `z3 apps/site/model/Directory.smt2` at the repository root. Expect `sat` for a reachable launch and `unsat` for a counterexample to scope, visibility, required outcomes or expiry monotonicity under fixed evidence and a nondecreasing clock. This is an integer model. The package tests independently exercise the TypeScript decision over 512 flag combinations and four time boundaries.

On a build with the browser runtime available, run `pnpm -C apps/site apps:verify-dist` to check the built `/HoBo/apps/` pages. Chromium uses the recorded test date for deterministic navigation and task checks, then moves to 2100 to check expiry. Set `PLAYWRIGHT_CHROMIUM_PATH` to a compatible binary when necessary. This fixture check cannot renew evidence. Use a fresh context at actual time to confirm both apps work before updating the evidence.

### README links

Choose an app and action at `/HoBo/apps/buttons/`. The publisher generates a Markdown link and an HTML anchor with an absolute Pages URL. Both include a static, revision-pinned SVG badge hosted on Pages with an action label as alt text. The review route accepts exactly `app`, `mode`, `ref` and an optional `repo` in canonical order. The repository must be a reviewed public owner and project, and the revision must match the current entry. Recreate the link after a revision change. A deployment request ends at review. There is no sign-in, server authorization or live provisioner on this static site.

The review page emits `hobo:review-counts` events on the document with numeric `opens` and `reviews` totals for that document's lifetime. Counts stay in memory. There is no collection endpoint, persistent analytics, referrer or source URL in the event. The site host still receives ordinary requests, so never put credentials in links.

Run `z3 apps/site/model/Handoff.smt2` for the counter invariant. Expect `sat` for a reachable completion, then `unsat` for a violation of the one-completion-per-opening bound across a transition. The package tests independently check the actual counter on all 2,048 traces of length 11. Run `pnpm -C apps/site apps:verify-dist` after building. The check renders both snippet formats, confirms the production origin, then substitutes only the loopback origin before following the links.

### Measuring setup and deciding which results to publish

From a build with current evidence, run `pnpm -C apps/site exec node scripts/apps-measure-dist.mts`. Chromium measures time from navigation to the directory, first completed task and a checked reset on a fresh page for each trial. The loopback test rejects external traffic, writes, residual browser storage and failed responses. Keep the host, revision, browser build and all individual trials with the measurements. These runs measure a local browser example only.

`/HoBo/guide/setup-evidence/` obtains public results through `publishEvidence`. To approve a journey, put its active release commit alone in `src/evidence/<journey>.ref` and its matching, sanitized `JourneyReview` (see `data-models/journey.cue`) in `src/evidence/<journey>.json`. For example, `publish.ref` is independent of `export.ref`. Include a link to the public, commit-pinned proof. The static build reads these records on the server. A missing file, malformed record or mismatched pin suppresses that result. Keep participant details out of the repository. A newcomer number is an anonymous ordinal in a single study. Count each participant once, including failed attempts. Use cold-start elapsed time and the number of setup decisions for every attempt. Verify charges, exposure and owned resource counts after the main run and after each attempt, including failures.

Omit an unverified journey. Remove its evidence and reopen its tracking issue immediately after a regression, charge, data exposure, unhandled negative test or incomplete teardown. A revision change requires fresh evidence for that journey. Reviews expire after 30 UTC days. Automated sessions and fixture results do not count toward the five-person minimum. Cold-start timing, monthly cost, recovery time and reliability need independent evidence before making further claims.

Run `z3 apps/site/model/Journey.smt2` from the root. Expect `sat` for a feasible four-of-five release and `unsat` for a counterexample to the arithmetic and safety rule. The abstract model treats evidence eligibility as an input. Package tests cover actual review selection, independent failure, duplicate participants and the safety rule over bounded cohorts. The gate checks recorded outcomes. It cannot authenticate human observations.
