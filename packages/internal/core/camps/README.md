# @hobo/camps

`camp()` describes an environment independently of its host. When a configured Yard hosts the Camp, the placement records its provider. A Trail can move the Camp between Yards. `resolveLocalBindings` supports offline Camp development.

Give a Camp a `logicalId` to identify it across independently declared Yard
placements. Its `id` identifies the current placement, and the Yard determines
its provider. Attaching an existing Camp to a new Yard retains its logical ID
and its authored configuration. Here the imported Vercel factory configures two placements of the same production Camp. Both share its logical ID.

```ts
import { camp } from "@hobo/camps";
import { defineStation } from "@hobo/stations/yard";
import { Yard } from "@hobo/yard-vercel";

const production = camp("production", { logicalId: "checkout/production" });
const east = Yard({ name: "east", regions: ["iad1"], camps: [production] });
const west = Yard({ name: "west", regions: ["sfo1"], camps: [production] });
export default defineStation("checkout", { yards: [east, west] });
```

Declare only the current placement in a CD topology. A live move additionally
uses a Trail to transfer state and cut over; changing the declaration alone
does not transfer data or retire the former provider's resources.

`CampConfig` types `bindle`, `defaultProvider`, `tiers`, `bindings` and
`runtime` as `never` and `tier` as `CampTier`, so a Camp that owns a Bindle,
selects a provider or names an unknown tier does not compile;
`test/camp.type-tests.ts` checks this. The CLI type-checks a Yard module before
it imports it.

## Honest scope

Implemented: parsing/normalizing camp configs into frozen `Camp` values,
canonical manifest hashing (`canonicalManifestHash`, sorted-key sha256), and
`resolveLocalBindings`, which substitutes lazy `${resource.property}` tokens in
a `WiringManifest`'s env through a caller-supplied `BindingResolverPort` — and
refuses any camp whose **derived/inferred** provider is not `local`. Not here: no
deployment, no cloud provider calls, no binding resolver implementation of its own.

## Commands

```bash
pnpm --filter @hobo/camps run build
pnpm --filter @hobo/camps run typecheck
pnpm --filter @hobo/camps run lint
pnpm --filter @hobo/camps run test
```

## Parse, don't validate

Camp construction validates the configuration and freezes its resource mappings
and placement requirements. The Camp keeps its authored local id. Yard
attachment qualifies that id with the Yard's id. `campToContract(camp)` returns
the local id, declared environment, labels and requirements used by selection. The protobuf wire format
and CUE constraints live in `data-models/`. Resolution failures throw
`BindingResolutionError`, and downstream functions accept parsed `Camp` values.
Labels and resolver properties are built from their own entries, so keys such
as `__proto__` and `constructor` stay data.

## Position in the event architecture

This package hosts no actor and appends nothing to an event store itself — a
`Camp` is an immutable value object. In the platform model it is the snapshot
carried on the `topology.CampComposed` event: composing a camp is the command,
the composition actor and event store live upstream in the deployment stream,
a camp-registry projection folds composed camps into the read model, and
`resolveLocalBindings` is a read-side consumer of that mapping for local dev.
