---
layout: ../../layouts/Docs.astro
title: Where to run your app
description: "Try HoBo in a browser, develop locally, rehearse on your server or check managed hosting options. See what runs, what persists and who pays."
---

# Where to run your app

HoBo helps you run an app and decide where to host it. **Start in the browser**
to see a working example without an account. HoBo is in pre-release.

- [Try an app in this tab](#try-an-app-in-this-tab) · No install
- [Develop on my computer](#develop-on-my-computer) · Edit the code
- [Use my own server](#use-my-own-server) · Rehearse offline
- [Use managed hosting](#use-managed-hosting) · Check availability

## Try an app in this tab

[Open Examples](/HoBo/examples/) in a browser with JavaScript and WebAssembly.
In the deployment console, keep **Local only** selected. Choose
**Deploy stations**, then **Hello World**
and **Deploy app**. Look for the greeting in **Preview**.

The tab runs the app on your device with no cloud bill. Close it to stop
the app. The browser may remember settings. You won’t get a public URL.
If WebAssembly is unavailable, try the local tutorial below.

## Develop on my computer

[Follow Getting started](/HoBo/guide/getting-started/) with Git, Node.js 24
and pnpm 10.33.4. You’ll run a web page and its private API on your computer.
Add `?name=Bo` to the printed address and look for **howdy, Bo**.
If the port is busy, add `--port 4100` to the command.

There’s no cloud bill. Closing the browser leaves the server running.
Press **Ctrl+C** in the terminal to stop it. Your files stay on disk.

## Use my own server

On a machine you administer, use the same [source setup](/HoBo/guide/getting-started/)
and run the [self-host example](https://github.com/Hobo-Labs/HoBo/tree/main/examples/self-host-yard)
from the repository root.

```sh
pnpm --filter @hobo/example-self-host-yard test
```

You pay for the machine. It runs the controller that records deployments
and simulates the hosting provider. Look for passing tests that reopen a
local database and recover deployment history. The tests clean up their
temporary data on exit. They leave no public app or background service.
Keep the terminal connected until they finish. If you need an always-on
site, check provider support first.

## Use managed hosting

**HoBo isn’t accepting hosted tenants yet.** [Check the trail map](/HoBo/guide/status/#what-runs-today)
for supported provider paths. For a live deployment you need a supported
provider account, permission to deploy and a budget. If any are missing,
stay local. A successful default `up` uses simulated infrastructure.

For a live run, the controller sends changes to the provider. Verify the
app at its provider URL. The provider can keep running the app and billing
your account after you disconnect. To stop charges, remove the deployment
and check for retained storage and other billable resources in that account.
