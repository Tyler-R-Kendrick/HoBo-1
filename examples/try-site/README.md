# Try-site examples

These two examples drive the static `/examples/` Home Station console. Each
`apps/<id>/` folder owns display metadata, a Bindle definition with its
executable runtime routes, and sparse deployment policy. `yards.json` lists the hosting previews the static console can display. The [Station module](station.deploy.ts) imports the executable Yards.

## Environment Station authoring (Pool Code)

Pool Code imports each selected target that supplies a configured deployment module. Targets that run through the preview runtime display their preview status.

```ts
import { defineStation } from "@hobo/stations/yard";
import cloudflare from "./yards/cloudflare.deploy.js";

export default defineStation("examples", {
  yards: [cloudflare],
});
```

Station authors import configured Yard objects. A provider package owns its Alchemy provider layer and the mappings from Bindle primitives to its resources. This workspace also contains catalog entries used by the Examples site. [Station declaration](station.deploy.ts) · [Yard modules](yards/)

## Route checkout by budget

From the repository root, run `pnpm --filter @hobo/example-try-site routing:demo` with Docker running. The [checkout Station](checkout.station.ts) imports the [AWS Yard](checkout/aws-yard.ts) and [Cloudflare Yard](checkout/cloudflare-yard.ts). Each maps the same [checkout Bindle](checkout/application.ts) to a different HTTP runtime. Alchemy deploys the Worker to workerd and the Lambda to the local AWS emulator. The command prints the deployment URLs and the greeting each selected service returns.

The price estimates and credits are test inputs, in monthly US dollars. With a $5 cap and $8 in credits, AWS has a net estimate of $0. When the credits expire, Cloudflare’s $3 estimate wins. Lower the cap to $2 and the gateway returns 503. Only `GET /checkout` can reach an upstream. The gateway checks readiness with `HEAD` and reuses each result for five seconds. Each request reapplies the current credit and cap. A healthy, affordable route stays in place unless switching would save at least $1 per month. A route that fails a health check or exceeds the cap loses that preference immediately. If all endpoints are unavailable, the gateway returns `503 no-healthy-offers`. If all healthy offers exceed the cap, it returns `503 budget-exhausted`. Both refusals send zero upstream GETs.

If an upstream GET fails after a successful probe, the gateway marks that host unavailable for five seconds. A transport failure or 5xx response allows one retry on the selector’s healthy, affordable fallback while the same budget is active. A policy refusal or 4xx response never triggers a retry. The [local HTTP test](test/budget-route.test.ts) changes readiness and counts requests using sample prices and a controlled clock.

Run `pnpm -C examples/try-site routing:demo --local --receipts` to print one JSON receipt per checkout GET. The `--local` option serves the checkout handler in process through a loopback gateway with the Station’s Yard prices. It needs no Docker daemon and provisions nothing. Omit `--local` to exercise the Alchemy emulators. The `--receipts` option replaces the gateway’s human-readable output with receipts in either mode. A retry has two attempts in one receipt. Their `source` distinguishes an upstream HTTP response from a transport failure reported as 502.

The local run with the supplied Yards produces these three decisions. Costs are monthly demo estimates.

| Cap | Reason | Upstream GETs | Result |
| --- | --- | --- | --- |
| $5 | `credits-preferred` | 1 | AWS 200 |
| $5 | `lowest-cost-within-budget` | 1 | Cloudflare 200 |
| $2 | `budget-exhausted` | 0 | Gateway 503 |

Pass a receipt callback as the third argument to `routeCheckout` or the fourth argument to `withCheckoutGateway` to inspect each completed checkout GET locally. Each receipt snapshots availability and credit-adjusted monthly estimates in millionths of a US dollar before forwarding. The selector’s reason explains the first choice or refusal. The attempts list records each upstream GET in order, including a failed read before a retry. The result gives the last attempted host and the HTTP status returned to the client. A refusal has an empty attempts list and no host. Custom Yards appear by Station position as `host-1`, `host-2` and so on. The receipt omits URLs, request data and response bodies. It adds no network calls.

If a deployment URL shows `unavailable`, the gateway excludes it. For local Lambda, find the Floci container with `docker ps` and inspect `docker logs <container>`. If it reports `No space left on device`, free space on Docker’s data volume so the emulator can stage the handler, then rerun the demo.

To try a different pool, remove a Yard from `checkout.station.ts` or import your own. The [team Yard fixture](test/fixtures/team-yard.ts) implements a third-party Alchemy resource. Its [integration test](test/budget-route.test.ts) deploys the resource, reads the resulting endpoint and checks how many requests arrive.

The [AWS Stack](checkout/aws.alchemy.run.ts) and [Cloudflare Stack](checkout/cloudflare.alchemy.run.ts) are also Alchemy entrypoints for accounts you control. Alchemy’s `plan` previews changes and `deploy` applies them with the selected profile and stage. [Alchemy CLI](https://alchemy.run/cli) · [Profiles](https://alchemy.run/environments/profiles)

## Temporary / agent stamps (no permanent tokens)

| Yard | Package | Examples path |
|---|---|---|
| cloudflare | `@hobo/cloud-cloudflare` | `/api/cf-temp` Temporary Accounts |
| lakebed | `@hobo/cloud-lakebed` | `/api/lakebed-temp` anonymous deploy |
| browser-wasm / webernetes / netlify | matching `@hobo/cloud-*` | `/api/provider-temp/:id` |

Railway is **not** an Examples OOB yard (no anon/temp deploy API).
Vercel is **not** an Examples yard (no anonymous deploy API; Vercel deploys
require an account-backed token).

Shared result shape: `hobo.temporary-environment-station/v1` (`@hobo/core`).

To add an example:

1. Copy an existing app folder and give `meta.json` a unique DNS-safe id.
2. Declare required Bindle capabilities and the exported executable `runtime`
   contract together in `app.ts`.
3. Keep policy sparse. Values merge as defaults → app policy → deployment
   policy; `maxReplicas` limits independent host previews and `maxConcurrent`
   only limits bootstrap workers. Redundancy and routing values are placement
   intent here; the static demo does not implement cross-host failover or mirroring.
4. To limit the static preview menu, select entries from `yards.json`. To add a deployment target, import a configured Yard object into the Station.
5. Run `pnpm --prefix examples/try-site test` and the site tests/build.

GitHub Pages never receives provider credentials.

## Maintenance

App definitions use typed component constructors, parsed dynamic modules, explicit Node types, and decorator metadata compatible with exact optional properties.

## Compare network plans locally

From the repository root run the following commands with Node 24 and pnpm.

```sh
pnpm exec turbo run build --filter=@hobo/economics-backend-routing
node examples/try-site/apps/route-lab/compare.ts
```

Optionally pass a network request JSON file as the first argument. The console
runs locally and does not send traffic or apply infrastructure changes.
The included fixture models checkout in Frankfurt, Amsterdam and Paris.
Frankfurt and Amsterdam share transit. The required transit-loss scenario
therefore needs Paris. Fixed prices cover every reserved resource even
when its path carries no normal traffic. All prices are illustrative micros.

Try `objective latency`, then `budget 150`. Inspect the selected plan marked
with an asterisk, its alternatives, and the event-by-event traffic table.
Try `down transit-a` and then `down paris` to remove all available paths.
Use `up transit-a` or `reset` to recover. Change queue load with
`demand checkout 10`, link speed with `capacity paris-link 8`, or delay
with `latency paris-link 30`. Enter `quit` to exit.

The routing library owns the network CUE, Protobuf and solver checks.
Its Pact exercises the same planner used by the console. To certify the
fixture after building, run the following from the repository root with
Z3 available.

```sh
node packages/internal/economics/routing/model/prove.mts examples/try-site/apps/route-lab/network.json
```

### Replay checkout receipts offline

After building the checkout example, capture a local run and verify its
receipt sequence from the repository root.

```sh
node --import ./scripts/lib/ts-loader.mts examples/try-site/budget-route.ts --local --receipts > checkout.ndjson
node --import ./scripts/lib/ts-loader.mts examples/try-site/checkout-replay.ts checkout.ndjson
```

The replay recomputes selection from the recorded health flags, cap,
credit, and cost inputs. It checks retries and the final status against
the receipt. The checkout fixture switches stateless HTTP handlers and
uses demo prices. Replay reports billed cost as unknown and makes no
provider calls. The Nod server moves persistent conversations and files
through a separate migration procedure.

### Recover failed emulator cleanup

The checkout deployment example writes `checkout-teardown.json` in its
private temporary state directory before each apply. If the process
stops during apply, `apply-pending` means a target may have been created.
After a confirmed apply, the target stays `teardown-pending` until
destruction succeeds. The ledger contains only the local stage and Yard
names, statuses, and observation time. Live charges are unknown.

On cleanup failure, keep the directory named in the error and use its
original stage and emulator configuration to retry destruction. Read the
ledger alongside Alchemy state. Keep both until the remaining targets
have been reconciled. A normal emulator run removes its private state.

### Save and reopen an issue

After `pnpm exec turbo run build --filter=@hobo/data-node-sqlite`, run
`node examples/try-site/issue-tracker.ts` from the repository root with
Node.js 24. It creates, completes and reopens a synthetic issue
in a temporary SQLite database. A second fixture owner cannot read or
modify the first record. The last record is read after closing and
reopening the database. Each run removes the database. The fixture owner
labels exercise query scoping. Neither a sign-in service nor a cloud
account is involved.

The [existing issue tracker recipe](../../packages/internal/manifest/recipes/README.md#recipes-shipped)
uses a Vercel app and Prisma data placement. The local fixture exercises
the same task while these candidate bindings remain separate.

| Candidate | SQL and data | Sign-in | Files | Realtime |
| --- | --- | --- | --- | --- |
| Supabase | Postgres binding for this example is unverified | Unverified for this example | Unverified for this example | Unverified for this example |
| [Neon](../../packages/internal/providers/data/neon/README.md) | HoBo declares a Postgres product. Verify the runtime role and database binding for the issue tracker. | Unverified for this example | Unverified for this example | Database notifications and app subscriptions need separate checks. |
| [Convex](../../packages/internal/providers/data/convex/README.md) | HoBo declares document data. Adapt the issue queries to Convex before comparing. | Unverified for this example | File storage is declared and needs an issue-tracker fixture. | Reactive data is declared and needs an issue-tracker subscription test. |

The provider descriptions refer to repository declarations. The executable
result above is SQLite only. A missing binding requires a supported
alternative or refusal before deployment.

## Compare developer recipes

Run the fixture commands from the repository root after installing the
workspace dependencies. They use controlled prices and synthetic resources.
No provider account is needed.

### Checkout behind one URL

```sh
pnpm -C examples/try-site test test/budget-route.test.ts
```

The gateway fixture sends checkout requests with an $8 AWS estimate, an $8
credit and a $3 Cloudflare estimate. The first GET returns 200 from AWS
under the $5 cap. After the credit expires, the next GET returns 200 from
Cloudflare. At a $2 cap, the gateway returns 503 with
`budget-exhausted`. The trace has no forwarded GET for that refusal.
A failing AWS response also exercises fallback before the credit expires.
These are fixture prices and results. The loopback gateway and disposable
test state are removed by the test.

For the Docker emulator path and its shared container, see
[Route checkout by budget](#route-checkout-by-budget). The stateless
checkout has no database to transfer.

### SQL API with Cloudflare and Neon

```sh
pnpm -C packages/internal/manifest/recipes test
```

Open the [SQL offer fixture](../../packages/internal/manifest/recipes/test/golden/recipe-cloudflare-neon-portable-sql-api-v1.offer.json).
Its resources are a temporary Worker API and a claimable Neon Postgres
database. The offer declares a Postgres dump migration profile and two
ownership actions. The compiler can disclose a Neon-serverless fallback
when Hyperdrive is unavailable. Review the fallback before deciding
whether it meets your latency and connection requirements. The suite’s
`compile.test.ts` case returns `BINDING_UNAVAILABLE` when neither SQL path
resolves.
Choose a destination with a supported binding before retrying.

### Leaderboard with Cloudflare and Upstash

The same recipe suite generates the
[leaderboard offer fixture](../../packages/internal/manifest/recipes/test/golden/recipe-cloudflare-upstash-live-leaderboard-v1.offer.json).
It requires a temporary Worker API and an Upstash Redis-compatible store.
The offer exposes export support for both placements. It supplies no
migration profile for moving the leaderboard, so verify sorted-score
behavior before choosing a replacement store.

### Ownership, costs and cleanup

The two offer fixtures expire 15 minutes after issue and require ownership
action within 24 hours of the fixture start. They record a zero fixture
sponsorship cap. To evaluate real costs, obtain a current quote for the
actual Worker, database or store and review its retention and ownership
terms. The offline compiler has no live endpoint and creates no resources
to delete. With authorized live resources, verify provider-by-provider
ownership and removal separately. A successful claim for one placement
does not guarantee the other succeeded.
