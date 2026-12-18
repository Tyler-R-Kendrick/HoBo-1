# @hobo/data-events

The reactive-streams + saga kernel for the HoBo data plane (S1-15b): a **Reactor** that folds materializations and
pushes recomputed snapshots over the `Streamer` port with reads-your-writes via
`seq`, and `defineSaga` for cross-aggregate choreography with compensation.
`emit` / `subscribe` over the event log live in `@hobo/core`.
The CLI bundle imports them from `@hobo/core`, so it does not include this package.

Builds on [`@hobo/data-cqrs`](../cqrs) (aggregates/commands) and
[`@hobo/core`](../../core/kernel) (EventEnvelope, EventStore, Streamer ports).

```ts
import { createReactor, defineMaterialization, defineSaga } from "@hobo/data-events";

const openOrders = defineMaterialization({
  name: "openOrders",
  readSet: ["order.Placed"],
  initialState: [] as { orderId: string }[],
  fold: (state, e) =>
    e.type === "order.Placed" ? [...state, { orderId: e.data.orderId }] : state,
});

const reactor = createReactor({ store, streamer });
const sub = await reactor.subscribe(openOrders, { subscriptionId: "sub:orders" });
const { seq } = await orders.execute(deps, "order:1", cmd, ctx);
await sub.awaitSeq(seq); // reads-your-writes: the just-placed order is now visible
```

## Pinned event bodies

`MIGRATION_EVENT_CONTRACTS` (`src/upcaster-corpus.ts`) pins the wire bodies of
the `migration.*` family. Each type has one current schema backed by the field
declarations in `@hobo/data-core`. The baseline in
`corpus/golden-replay-baseline.json` pins the encoded wire bodies.
`runCanDeployUpcasterGate` checks the supplied fixture contracts against their
declared schemas in the event and CD test suites; those suites pass it a
baseline built from the parsed file's `schema` and filtered `entries` rather
than a spread copy. The CLI can-deploy path does not run this fixture gate.

`test/migration-fact-contracts.test.ts` runs every `@hobo/data-core` executor
against the reference engine, journals the facts on the real event store, and
validates each one against the current version of its contract — so an
emitter and its pinned body cannot drift apart.
