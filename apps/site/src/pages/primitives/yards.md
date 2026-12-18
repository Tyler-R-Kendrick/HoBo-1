---
layout: ../../layouts/Docs.astro
title: Yards
description: "Import the Yards that can host your application and route across their endpoints under a shared budget."
---

# Yards

A **Yard** represents a cloud hosting provider. Local hosting is the only exception. A [Station](/HoBo/primitives/stations/) registers the Yards eligible to host an application. Each provider module maps the application’s [Bindle](/HoBo/primitives/bindles/) to Alchemy resources and supplies the SDK layer that deploys them.

For a local deployment, the local Yard hosts the Bindle on your own computer. Adding another application to that computer means declaring another Bindle. Both can use the same Yard.

## Give checkout two endpoints

In the checkout example, each module configures its own Yard for the same Bindle. The Station imports those objects and keeps them in declaration order.

```ts
import { defineStation } from "@hobo/stations/yard";
import { awsCheckout } from "./checkout/aws-yard.js";
import { cloudflareCheckout } from "./checkout/cloudflare-yard.js";

export default defineStation("checkout", {
  yards: [awsCheckout, cloudflareCheckout],
});
```

The gateway evaluates endpoint health, credits and monthly cost. With the same request URL, a change in budget can send checkout to another eligible endpoint. If no healthy endpoint fits, the gateway returns HTTP 503. [Run the routing example](https://github.com/Hobo-Labs/HoBo/tree/main/examples/try-site)

## Bring your own provider

Implement the primitives your host supports and supply their Alchemy provider layer with `configureYard` from `@hobo/iac-alchemy/yard`. Your module exports the configured object for Stations to import. The example team provider implements a web resource, serves the checkout Bindle and releases its listener when the resource is deleted. [Team provider source](https://github.com/Hobo-Labs/HoBo/blob/main/examples/try-site/test/fixtures/team-yard.ts)

A provider can host several [Camps](/HoBo/primitives/camps/) that share settings such as regions and identity. A [Junction](/HoBo/primitives/junctions/) federates Yards that need shared policy or connectivity.
