# @hobo/yards

A Station registers the provider libraries that can deploy its Bindles. A Yard carries its executable primitive mappings and provider Layer. The Alchemy adapter checks that the Layer implements the services its resources require.

## Register deployment targets

Import `defineStation` from `@hobo/stations/yard` in this workspace or `@hobo-labs/platform-sdk/yard` in a published SDK installation.

Import configured Yard objects and pass them to the Station in the order you want it to consider equally priced offers. The Station retains those objects, including each provider’s resource mappings. Its `yardRefs` field contains sorted names for serialized topology.

```ts
import { defineStation } from "@hobo-labs/platform-sdk/yard";
import { primary, overflow } from "./deployment-targets.js";

export default defineStation("checkout", { yards: [primary, overflow] });
```

The fluent API accepts the same configured objects with `buildStation("checkout", station => station.yard(primary).yard(overflow))`. The runnable checkout Station imports two Yards, deploys the same Bindle to both and routes requests under a monthly budget. [Checkout Station](../../../../examples/try-site/checkout.station.ts)

## Supply a custom Yard

In your provider module, import `configureYard` from `@hobo-labs/platform-sdk/provisioning/alchemy/yard` (`@hobo/iac-alchemy/yard` in the workspace). Call it with `{ name, properties, mappings, providers }`. Each mapping’s `build` returns an Effect that declares the primary Alchemy resource, the resources it owns and the dependencies it binds. The `providers` factory supplies the Alchemy Layer that implements those resources. TypeScript checks that the Layer includes each provider service required by the mapping Effects. The returned Yard keeps the concrete types of both.

The team-provider example implements an SDK Resource with `Provider.succeed`, maps the Bindle’s API primitive to that Resource and exports a configured Yard. [Team provider implementation](../../../../examples/try-site/test/fixtures/team-yard.ts)

## Describe provider inventory

`@hobo/yards/catalog` parses product bindings, region constraints, Camps and other provider inventory. A provider with an existing catalog can pass it to `configureYard(catalog, { mappings, providers })`. Serialized inventory carries the provider and product identifiers used in receipts. A Station needs the provider module’s configured Yard to deploy.

Provider Yard mappings may return a binding without a primary resource when no new resource is created. The mapping still reports its bound dependencies and returns an empty resource list.

`yardToContract` projects inventory to the topology wire format. `seedLocalhostYard` derives local inventory from capability observations. The catalog parser validates profile names, canonicalizes bindings and rejects duplicates or embedded credentials. Credential-like keys are refused at any depth of Yard, resolver default and binding properties, and Yard, resolver default and binding properties refuse `__proto__`, `constructor` and `prototype` keys at any depth. Canonical properties and labels are null-prototype records, so a label key such as `__proto__` stays data. [Yard binding contract](contracts/pacts/yard-binding-rows.pact.json)

## Validate stage names

`parseYardStage` accepts an Alchemy stage name (`^[a-z0-9][-_a-z0-9]*$`) and
throws `YardStageError` for anything else; `isYardStage` returns a boolean
instead. `isProductionYardStage` is true for `prod` and `production`, and
`selectDatabaseBranchForStage` returns the production branch (default `main`)
for those stages and `preview-<stage>` for the rest. Provider packages use these
so a stage is checked the same way everywhere.

## Scripts

```sh
pnpm --filter @hobo/yards test
pnpm --filter @hobo/yards build
```

## Related

- `@hobo/camps` — Camp topology objects
- `@hobo/manifest-bindings` — capability bindings, connectivity, and the resolution event family
- `@hobo/manifest-profiles` — the profile ids binding rows name
- `@hobo/junctions` — cross-Yard federation topology (thin)
- `@hobo/control-plane` — control-plane runtime (private)
- `examples/self-host-yard` — disk-backed Yard composition example
