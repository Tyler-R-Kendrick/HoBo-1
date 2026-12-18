# @hobo/policy

Production policy decision model and built-in TypeScript engine. S3-07 (HOBO-633)
promotes agent guardrails (FR-022, BR-011): per-action-class approval gates,
`spendCapUsd` enforcement, and destroy protection with event-sourced
`policy.Decided` facts.

`canAgentProceed` releases a `require-approval` decision only when every
approval obligation on it has a matching `policy.ObligationSatisfied`. It and
the posture evaluator combine their obligations with `conjunction` from
`@hobo/core/decision`: a failing clause or finding denies, an unknown one keeps
the result unknown, and an empty set is decided explicitly.

Canonical JSON keeps every own key of a parsed object as data, so a context key
named `__proto__` stays in the request and changes its `inputHash`.

## Exports

- `@hobo/policy` — policy IR parsers plus agent guardrail evaluation.
- `@hobo/policy/guardrails` — agent guardrail surface only.

## Verification

```sh
pnpm --filter @hobo/policy test
pnpm --filter @hobo/policy test:contract:consumer
```
