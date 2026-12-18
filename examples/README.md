# HoBo examples

Run commands from the repository root after [installing HoBo](../README.md#quickstart).
Start with a page you can open in a browser or pick a test that exercises
one part of the system. For smaller snippets, see [reusable patterns](../packages/internal/core/patterns/README.md).

## Run an app

- [**Hello, Bo**](hello-bindle/README.md) — follow a greeting from a public
  web page to a private API. Run `pnpm hobo dev --serve --cwd examples/hello-bindle`
  and open `/?name=Bo` on the printed URL.
- [**Multi-cloud shop**](multi-cloud-shop/README.md) — see how a storefront,
  API, key-value store and queue fit in one Bindle.
- [**Browser examples**](try-site/README.md) — explore the hello-world and
  to-do apps in the Examples console.
- [**Route checkout by budget**](try-site/README.md#route-checkout-by-budget)
  — with Docker running, try the [three-request demo](../README.md#quickstart)
  and see why the final request stops at the gateway.

## Compare deployment recipes

Use the [checkout, SQL API and leaderboard walkthroughs](try-site/README.md#compare-developer-recipes)
to inspect routing, resource ownership and portability without a provider
account. The checkout fixture runs requests through the gateway. The SQL API
and leaderboard fixtures compile their deployment offers for review.

## Explore through tests

| Example | What to look for |
| --- | --- |
| [Durable agent](durable-agent/README.md) | A workflow invokes tools. This example has no standalone Bindle. |
| [Self-hosted Yard](self-host-yard/README.md) | The control plane runs in-process with a SQLite event log. |
| [Runner balancing](ci-runner-balancing/README.md) | The dispatcher compares available credits and billable cost. |
| [Research connector](firecrawl-research/README.md) | See how an app declares an external service. Live calls need a Station-issued connection token. |

For example, run the agent tests with `pnpm --filter @hobo/example-durable-agent test`.
Each example’s README explains its requirements and what the tests cover.

## GitHub Pages try catalog

`examples/try-site/apps/<id>/` is the source of truth for the public Examples
tabs. Each app owns its display metadata, sparse budget policy, provider-specific
Yard/Junction topology, executable runtime descriptor, and real
`@hobo/bindles` source. The site build parses those files and emits a static
catalog; the browser never relies on repository directory listing.

To add an app, copy one existing app folder, choose a unique DNS-safe id, keep
the runtime descriptor and Bindle declaration aligned, and add its acceptance
case to the `try-site` package tests. Policies are sparse and merge in this
order: Home Station defaults, app policy, then deployment policy. `maxReplicas`
limits live Environment Stations; `maxConcurrent` only limits bootstrap work.
Every Yard names one provider. Multi-provider deployments list multiple Yards
and compose them through the example's Junction.

The static site never provisions a remote provider directly. The
`browser-wasm` Yard hosts **in-page** on the deployed site (the WIT runtime
ships with the Pages deploy; `scripts/release/deploy-site.mts` refuses to publish
without it, and `examples:verify-dist` drives the built artifact end-to-end
before every publish). Webernetes/Lakebed stations provision through the
optional local bridge (`?bridge=`); Cloudflare and Netlify report a
precise executor/bridge requirement until a trusted bootstrap path exists —
per-target failures skip with remediation and never abort the pool. No token,
claim URL, or account-level credential belongs in app metadata, generated
catalogs, terminal output, or browser storage.

## Conventions

- Package name `@hobo/example-<name>`, private, ESM, scripts `test`,
  `typecheck`, `lint` (see [`hello-bindle/package.json`](./hello-bindle/package.json)).
- All `.proto`/`.cue` live under the package-local `data-models/` only; every
  proto message carries a matching CUE `#Type:` constraint; generated output
  is checked in under `src/_generated/` (`buf generate data-models --template
  ../../buf.gen.yaml -o src/_generated`).
- Service boundaries ship executable PACT contracts under `contracts/pacts/`.
- `npm run architecture:guard` must pass for any example change.
