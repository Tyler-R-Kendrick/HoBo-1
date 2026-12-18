<p align="center">
  <img src="apps/site/public/parallax/bo-idle-cutout.png" width="112" alt="Bo at rest, a small ink-black traveler carrying a bindle">
</p>

<h1 align="center">HoBo</h1>

<p align="center">
  <a href="#quickstart">Run demo</a> ·
  <a href="#ai-agent-workflow">Agents</a> ·
  <a href="#hobo-ci">CI</a> ·
  <a href="#hobo-cd">CD</a> ·
  <a href="docs/index.md">Docs</a>
</p>

**Where should the next request go when your cloud credits run out?**
HoBo can switch to a healthy host within budget and keep the same URL.
[Pre-release limits](docs/reference/live-provider-matrix.md)

## Quickstart

**Do not run `npx hobo`.** It runs an unrelated npm package.
Use `pnpm hobo` from the installed checkout. The [npm package guide](docs/reference/package-namespaces.md#public-npm-packages) lists the CLI, SDKs and other release packages.

The demo sends three requests to `/checkout` on local AWS and Cloudflare
emulators. You won’t need cloud credentials.

Use Git, [Node.js 24 and pnpm 10.33.4](docs/development/mise.md) and a running
Docker engine. Installation sets up Git hooks. The first run builds packages
and downloads images. **No Docker?** Stop after installation and
[say hello to Bo](examples/hello-bindle/README.md).

```sh
git clone --recurse-submodules https://github.com/Hobo-Labs/HoBo.git
cd HoBo
pnpm install --frozen-lockfile
pnpm -C examples/try-site routing:demo
```

Look for two `ready` endpoints and one `Gateway` URL. Each `Upstream` line
shows where the gateway sent the request. The monthly costs are test inputs.

| What changed | Response to `GET /checkout` |
| --- | --- |
| $5 cap, $8 AWS credit | `200 Hello from AWS Lambda!` |
| Credit expires | `200 Hello from Cloudflare Workers!` |
| Cap drops to $2 | `503 budget-exhausted` |

**That last 503 is the budget working.** The credit covered the entire
Lambda estimate of $8. When it expires, the $3 Worker wins. With only $2
to spend, the gateway stops the request before it reaches either service.

<details>
<summary>Watch the three requests in a terminal</summary>

![One checkout URL returns a Lambda greeting, a Worker greeting, then a budget refusal](docs/assets/budget-routing.gif)

</details>

If a service shows `unavailable`, the gateway skips it even with credit left.
[Check the local emulators](examples/try-site/README.md#route-checkout-by-budget)
or [get help](SUPPORT.md). The demo closes the gateway and tears down the
example deployments on exit. The shared `alchemy-floci` emulator can stay
running. If no other project needs it, stop it with `docker stop alchemy-floci`.

## Why HoBo exists

A cloud credit can expire long before the app does. HoBo separates what
the app needs from where it runs. The [checkout **Bindle**](examples/try-site/checkout/application.ts)
asks for an HTTP service. Each **Yard** maps that service to a provider resource.
The [**Station**](examples/try-site/checkout.station.ts) lists the eligible Yards.

```ts
import { defineStation } from "@hobo/stations/yard";
import { awsCheckout } from "./checkout/aws-yard.js";
import { cloudflareCheckout } from "./checkout/cloudflare-yard.js";

export default defineStation("checkout", {
  yards: [awsCheckout, cloudflareCheckout],
});
```

**What if the Worker takes the day off?** In
[`examples/try-site/checkout.station.ts`](examples/try-site/checkout.station.ts),
remove `cloudflareCheckout` from the `yards` array and rerun the demo.
The first request still reaches Lambda. The second now gets a 503, too.
Put the Worker back to restore the original route.

<details>
<summary>Follow a request from the Station to the service</summary>

1. The [AWS Yard](examples/try-site/checkout/aws-yard.ts) maps `web` to Lambda.
   The [Cloudflare Yard](examples/try-site/checkout/cloudflare-yard.ts) maps
   it to a Worker. Each supplies its own Alchemy provider layer.
2. [Deployment](examples/try-site/checkout-deployment.ts) reads each URL
   from its Alchemy Stack’s output.
3. The [gateway](examples/try-site/budget-route.ts) probes the resolved URLs
   with `HEAD /checkout`. It forwards the request to the healthy endpoint the
   [budget selector](packages/internal/economics/backend-routing/src/budget-target.ts)
   chooses, or returns a 503 if none qualify.

</details>

<details>
<summary>Bring your own Yard</summary>

Use `configureYard` from `@hobo/iac-alchemy/yard` to supply a mapping and
provider layer, then import the configured Yard into the Station. The
[team Yard](examples/try-site/test/fixtures/team-yard.ts) and its
[integration test](examples/try-site/test/budget-route.test.ts) exercise the
same path with a custom resource. The test checks the resolved URL, counts
requests at the service, and verifies that the refused request never arrives.

For a live deployment, [configure an Alchemy profile](https://alchemy.run/environments/profiles)
with credentials for each target account. Review the
[provider matrix](docs/reference/live-provider-matrix.md) before applying changes.

</details>

## AI agent workflow

1. Read [AGENTS.md](AGENTS.md) before editing the repo. Follow the
   [quickstart](#quickstart) through `pnpm install --frozen-lockfile`. You can skip Docker
   for this check.
2. Run `pnpm hobo --help` from the repo root. Look for **HoBo CLI**.
   The workspace package is [`@hobo/cli`](apps/cli/package.json).
   **Do not run `npx hobo`.** That npm package belongs to another project.
3. Probe the [greeting example](examples/hello-bindle/README.md) once.
   The command starts the local services, prints `-> 200` and exits.

```sh
pnpm hobo dev --once --cwd examples/hello-bindle
```

The [MCP server](.mcp.json) is named `hobo`.
Keep credentials out of chat and command arguments.
[Agent briefing](apps/site/public/llms.txt) · [Tool setup](docs/development/agent-tooling.md)

## HoBo CI

**Which runner would take this job?** From the [installed checkout](#quickstart),
preview the runner order offline. The first `pnpm hobo` command builds the
CLI if needed. This preview starts no jobs.

```sh
pnpm hobo ci route --machine self-hosted --github ubuntu-24.04
```

Expect `Routed to ubuntu-24.04 (github).` Look under `Passed over` to see
why. Without `--facts` the preview assumes no fleet or machine capacity.

For live jobs, [connect the repository](docs/ci/setup-guide.md) first.
The default GitHub Actions fleet label is **`runs-on: hobo`**.
[Agent setup instructions](apps/site/public/ci/setup.md)

[Runner order](packages/internal/ci/core/RUNNER-ORDER.md) · [CI commands](apps/cli/CI.md) ·
[Budgets](packages/internal/ci/core/README.md)

## HoBo CD

**Which build reaches stable?** HoBo CD promotes an artifact by digest.
The artifact and its provenance travel together as **Freight**. Promotions can require
approval, a change window and a health check.

From the [installed checkout](#quickstart), inspect HoBo’s own release
pipeline. With the default local settings, `apply` writes three definitions
to the Station’s SQLite journal. These commands publish nothing.

```sh
pnpm hobo deploy pipeline apply --file deploy/release/train.delivery.ts
pnpm hobo deploy pipeline graph hobo-release-oci
```

Look for `applied 3 pipelines`, then find `candidate` under the `stable`
node’s `fromNodes`. On promotion, candidate publishes the image and stable
verifies the same digest at the registry.

[Release declaration](deploy/release/train.delivery.ts) · [CD commands](apps/cli/CD.md) ·
[Operator runbooks](docs/runbooks/cd/index.md)

## Repository map

[Apps](apps/) · [CLI](apps/cli/) · [MCP](apps/mcp/) ·
[SDK](packages/sdk/) · [Platform SDK](packages/platform-sdk/) ·
[Core](packages/core/) · [Engine](packages/engine/) ·
[Internal packages](packages/internal/) ·
[Examples](examples/README.md) ·
[Documentation](docs/index.md)

Follow an import to its source. For example, `@hobo-labs/sdk/adapters/hono`
starts in [`packages/sdk/adapters/hono/index.ts`](packages/sdk/adapters/hono/index.ts).
The [package map](docs/reference/package-namespaces.md) shows how the release
build bundles the internal workspaces.

<details>
<summary>Working on HoBo</summary>

### How to work in this repo

See [Contributing](CONTRIBUTING.md) for setup and sign-off. Check the
submodule with `pnpm run pins:status`. Restore a missing checkout with
`pnpm run pins:fetch ts-autocode`, then rerun `pnpm install --frozen-lockfile`.
Use `pnpm run pins:bump ts-autocode <ref>` only to change the pin.

### CI and gates

Run `pnpm run agent:check -- --staged` on your changes before opening a
pull request. [CI Fabric](.github/workflows/hobo-ci.yml) checks ready pull
requests, merge groups and pushes to `main`.

### Documentation maintenance policy

Follow the [writing guidelines](docs/index.md#writing-and-maintaining-docs).
When behavior changes, update the guide and rerun the example.

</details>

[HoBo Labs](https://github.com/Hobo-Labs) maintains HoBo with its
[contributors](https://github.com/Hobo-Labs/HoBo/graphs/contributors).
[Get help](SUPPORT.md) · [Report a vulnerability privately](SECURITY.md) ·
[Code of conduct](CODE_OF_CONDUCT.md) · [MIT license](LICENSE)
