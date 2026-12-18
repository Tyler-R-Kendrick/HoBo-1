Executable PACT consumer evidence for `@hobo/economics-dispatcher` service boundaries.

| Pact | Boundary |
|---|---|
| [`pacts/dispatch_decision.pact.json`](./pacts/dispatch_decision.pact.json) | Broker/stations dispatch-decision boundary |
| [`pacts/quoted_dispatch.pact.json`](./pacts/quoted_dispatch.pact.json) | Pricing-backed minimum-incremental-billed quoted dispatch boundary, including stale and unavailable pricing rejection and developer-model provenance |

The consumer contract includes the all-ineligible hard-budget result: registered
candidates do not imply authority to run, and refusal carries no
`dispatch.Decided` fact. These are hand-authored expectations; they do not prove
provider billing behavior. Reservation finance, running-hold retention and
snapshot retry invariants are exercised by `test/budget-safety.test.ts`.

Run consumer tests:

```sh
pnpm --filter @hobo/economics-dispatcher test:contract:consumer
```
