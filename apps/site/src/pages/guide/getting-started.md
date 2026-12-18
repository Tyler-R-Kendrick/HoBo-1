---
layout: ../../layouts/Docs.astro
title: Getting started
description: "Try an app in your browser, review what running Nod requires, or build your first app from a checkout."
---

# Getting started

## Launch a website you already built

[Prepare your first deployment](/HoBo/launch/) from a dedicated public folder, a local checkout or a retained release. After [setting up the CLI](#prerequisites), run `pnpm --silent hobo up --cwd ./dist --what-if --json` from the HoBo checkout with your static output in `./dist`. Check the file count. Remove `--what-if` to start and open `data.primaryUrl` on that computer. Run `pnpm --silent hobo down --cwd ./dist` to stop it.

Include only index.html and public assets. Keep server code, secrets, links and project configuration outside this folder. The site stays local. For delivery to a configured Yard, use a retained release and review the target and cost with the owner.

## Try an app in your browser

Open the [browser trials](/HoBo/apps/?trial=yes) in a browser with
JavaScript and WebAssembly enabled. Choose **Personal greeting**, start
the trial, then enter your name. The greeting appears in the same tab.
Reset or reload to discard the trial data. If the start button stays
disabled, check the message on that app’s page and try another listed app.

## Set up Nod on a computer you control

[Explore Nod](/HoBo/apps/nod/) for requirements and the pinned upstream
source. For HoBo’s local edition, use a single-owner Linux amd64 host with
Docker Compose and an owner store. Follow the [local Nod setup](https://github.com/Hobo-Labs/HoBo/tree/main/examples/nod#start-the-assistant)
until you can open Nod, sign in and receive a reply through the local model.
If preparation or sign-in fails, follow the
[recovery steps](#recover-or-stop-nod) before retrying.

## Understand what you could pay

The [browser trials](/HoBo/apps/?trial=yes) use this device and require no
hosting account. For Nod, review the host, storage, backup and model costs
before choosing where to run it. Use the costs and limits for your actual
host and model. If a price, spending limit or credit expiration is unknown,
ask the provider or use the local model before approving any paid option.

## Recover or stop Nod

In the local edition, return to the original project directory and reconnect
its owner store if sign-in entries are missing. If the local model is
unavailable, check the preparation and readiness steps in the
[local Nod setup](https://github.com/Hobo-Labs/HoBo/tree/main/examples/nod#start-the-assistant)
before trying again. Use the same project directory and HoBo home to pause
with `hobo down` and resume with `hobo up`. The volumes retain your data
while paused. Before you delete an installation, save the volumes and
original owner entries if you need to recover it later.

For a production handoff, record who owns the host, billing and owner store.
Check service readiness, verify a backup restore and agree on a recovery
contact before handing over. Give the owner the recovery instructions and
share access through the owner store. Consult the
[readiness matrix](/HoBo/operations/readiness/) for current HoBo evidence.

## Build a local example

Run a web page that calls a private API, then follow the line that connects
the two services.

### Prerequisites

Use Git, Node.js 24 and pnpm 10.33.4. HoBo is pre-release. Work from a
Git clone with submodules. **Do not run `npx hobo`.** It runs a different
package. The root command `pnpm hobo` uses the `@hobo/cli` workspace CLI.
This example needs no cloud account.

### Run the example

Installation configures Git hooks. The first `pnpm hobo` invocation builds
the CLI and the Hono adapter if the binary is missing.

```sh
git clone --recurse-submodules https://github.com/Hobo-Labs/HoBo.git
cd HoBo
pnpm install --frozen-lockfile
pnpm hobo dev --serve --cwd examples/hello-bindle
```

Open the URL printed after `listening on`. The page says **howdy, world**.
Add `?name=Bo` to that URL. The greeting should change to **howdy, Bo**.

- **Missing `external/ts-autocode`?** Run `pnpm run pins:fetch ts-autocode`
  in your clone and repeat the install.
- **Port in use?** Add `--port 4100` to the last command.
- **Running in CI?** Replace `--serve` with `--once` to probe the page
  and exit. A successful probe prints `-> 200`.

### Follow the greeting

Open `examples/hello-bindle/src/bindle.ts`. This [Bindle](/HoBo/primitives/bindles/)
describes the two services and the connection between them.

```ts
import { bindle, env } from "@hobo/bindles";
import { honoEntrypoint } from "@hobo/bindles-hono";

import { app as api } from "./api.js";
import { app as web } from "./webapp.js";

const campEnv = env({ GREETING_PREFIX: "howdy", APP_TITLE: "howdy" });

export default bindle("hello-bindle", (b) => {
  const a = b.api(honoEntrypoint(api)).with(campEnv);
  const w = b.web(honoEntrypoint(web)).with(campEnv).dependsOn(a);
  return { api: a, web: w };
});
```

1. The web handler in `src/webapp.ts` reads `APP_TITLE` for the heading.
2. The call to `.dependsOn(a)` declares that the page needs the API. The
   local [Camp](/HoBo/primitives/camps/) supplies its address in
   `services__api__http__0`.
3. The page calls `/hello?name=Bo` on that address. The API in `src/api.ts`
   reads `GREETING_PREFIX` and sends back the greeting.

**Try a sailor’s greeting.** Press Ctrl+C, change only `GREETING_PREFIX`
to `"ahoy"` and restart the last command. Reload `/?name=Bo`. The heading
stays **howdy** while the greeting changes to **ahoy, Bo**. Restore
`"howdy"` before running the example’s tests.

### Choose a host

The local [Yard](/HoBo/primitives/yards/) hosts both services for this run.
You can leave their application code alone when changing how the host
supplies an address or a resource. A live cloud deployment requires
provider configuration and credentials.

To try two providers with one route, start Docker and run the
[checkout demo](https://github.com/Hobo-Labs/HoBo#quickstart) from the repo root.
The demo downloads local emulator images on first use.

```sh
pnpm -C examples/try-site routing:demo
```

The demo sends three requests to the same URL. When the credit expires,
the Worker takes over from Lambda. At the lowest cap, the expected result
is `503 budget-exhausted`. The demo removes its deployments on exit.
The shared `alchemy-floci` container can stay running.

## Where to next

- [Explore the CLI](/HoBo/guide/cli/) for commands you can run from a checkout.
- [Read the core concepts](/HoBo/guide/concepts/) for how Camps, Yards and Junctions fit together.
- [Use HoBo with an agent](/HoBo/agents/) for scoped credentials and tools.
