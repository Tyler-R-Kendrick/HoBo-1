---
layout: ../../layouts/Docs.astro
title: Runner routing
description: "How HoBo CI picks a runner provider for a job: eligibility, price ranked by the Dispatcher, then the budget policy, shown on worked decisions."
---

# Runner routing

Runner routing chooses a runner *provider* for a job by tier and cost; it is routing, not a fleet. Given a job and the providers an account has connected, the balancer returns **every provider that could take the job, best first**, and a **coded reason** for each one that could not. Nothing is chosen silently.

## Same path as placement

| Step | Question | Decided by |
|---|---|---|
| Eligibility | Can this provider run the job at all? | Visibility, ownership, Docker, forks, isolation, health, free slots, and whether the queued label can still reach it |
| Price | What does the job add to this month's bill? | The pricing engine, ranked by the [Dispatcher](/HoBo/reference/packages/) |
| Policy | Is that cost allowed? | The budget policy, with the same measurements CI admission uses |

The three are asked in order and never merged: a provider that cannot run the job is not priced, and a price is not an admission.

## Ranking admitted providers

`min-cost` selects the smallest projected charge across every provider that
can take the job. A tie favors a provider with usable included minutes.
`maximize-credits` prefers usable included minutes first, then the smallest
charge. Providers tied on both keep their order in the fleet configuration,
except that prepaid-only placement first prefers the lower fraction of occupied
slots. A provider without a concurrency ceiling uses its active-job count.

Prepaid-only placement accepts a zero-charge quote. A paid quote requires a
nonnegative whole-microdollar balance observed no later than the decision and
no more than three hours before it. The balance must cover the entire quote.
When a plan includes minutes, the remaining allocation must be known.

## Worked decisions

Each table is the balancer's **real output** for a 20-minute job: the whole catalog connected, a three-slot box, every paid plan already open. They are regenerated from the code.

### A pull request while the box has room

For this public, organization-owned repository, the job fits inside Blacksmith’s included minutes. Several other providers also quote zero. Usable credits break the tie.

<!-- generated:box-free:start -->
<!-- Generated from the runner routing code by packages/internal/ci/core/scripts/runner-routing-docs.ts. Do not edit by hand. -->

| Rank | Member | Job asks for | Adds to the bill |
| --- | --- | --- | --- |
| 1 | Blacksmith runner | `blacksmith-4vcpu-ubuntu-2404` | $0 (included minutes) |
| 2 | Lizard runner | `lizard-medium-ubuntu-2404` | $0 (included minutes) |
| 3 | Cloudflare Sandbox | `hobo` | $0 (included minutes) |
| 4 | HoBo box worker | `hobo` | $0 |
| 5 | GitHub-hosted runner (public repository) | `ubuntu-24.04` | $0 |
| 6 | Agent37 VM instance | `hobo` | $0.01044 |
| 7 | Boat sandbox (API) | `hobo` | $0.012 |
| 8 | Freestyle VM | `hobo` | $0.08816 |
| 9 | Daytona sandbox (Linux VM) | `hobo` | $0.1104 |
| 10 | E2B sandbox (Hobby) | `hobo` | $0.1104 |
| 11 | E2B sandbox (Pro) | `hobo` | $0.1104 |
| 12 | Blaxel sandbox | `hobo` | $0.1104 |
| 13 | Modal Sandbox | `hobo` | $0.15864 |
| 14 | Runloop Devbox | `hobo` | $0.2112 |

| Not chosen | Code | Why |
| --- | --- | --- |
| Box of the agent that opened the pull request | `fleet.docker` | member has no Docker daemon |
| Remote actions-runner-controller scale set | `fleet.isolation` | job requires a machine nothing else shares; this member is shared |
| Boat CI runner | `fleet.visibility` | public repositories are off at this provider until the owner turns them on |
| Jog runner | `fleet.visibility` | provider does not serve public repositories |
| Daytona sandbox (container) | `fleet.isolation` | job requires a machine nothing else shares; this member is shared |
| Lizard sandbox (API) | `fleet.docker` | member has no Docker daemon |
| Northflank sandbox | `fleet.docker` | member has no Docker daemon |
| Depot runner | `fleet.visibility` | public repositories are off at this provider until the owner turns them on |
| GitHub-hosted runner (private repository) | `fleet.visibility` | provider does not serve public repositories |

<!-- generated:box-free:end -->

### The same pull request, box full

The box drops out with `fleet.capacity`. The cheapest rented provider that may serve a public repository takes the job: Blacksmith, because the job fits inside its included minutes.

<!-- generated:box-full:start -->
<!-- Generated from the runner routing code by packages/internal/ci/core/scripts/runner-routing-docs.ts. Do not edit by hand. -->

| Rank | Member | Job asks for | Adds to the bill |
| --- | --- | --- | --- |
| 1 | Blacksmith runner | `blacksmith-4vcpu-ubuntu-2404` | $0 (included minutes) |
| 2 | Lizard runner | `lizard-medium-ubuntu-2404` | $0 (included minutes) |
| 3 | Cloudflare Sandbox | `hobo` | $0 (included minutes) |
| 4 | GitHub-hosted runner (public repository) | `ubuntu-24.04` | $0 |
| 5 | Agent37 VM instance | `hobo` | $0.01044 |
| 6 | Boat sandbox (API) | `hobo` | $0.012 |
| 7 | Freestyle VM | `hobo` | $0.08816 |
| 8 | Daytona sandbox (Linux VM) | `hobo` | $0.1104 |
| 9 | E2B sandbox (Hobby) | `hobo` | $0.1104 |
| 10 | E2B sandbox (Pro) | `hobo` | $0.1104 |
| 11 | Blaxel sandbox | `hobo` | $0.1104 |
| 12 | Modal Sandbox | `hobo` | $0.15864 |
| 13 | Runloop Devbox | `hobo` | $0.2112 |

| Not chosen | Code | Why |
| --- | --- | --- |
| HoBo box worker | `fleet.capacity` | all 3 slots are in use |
| Box of the agent that opened the pull request | `fleet.docker` | member has no Docker daemon |
| Remote actions-runner-controller scale set | `fleet.isolation` | job requires a machine nothing else shares; this member is shared |
| Boat CI runner | `fleet.visibility` | public repositories are off at this provider until the owner turns them on |
| Jog runner | `fleet.visibility` | provider does not serve public repositories |
| Daytona sandbox (container) | `fleet.isolation` | job requires a machine nothing else shares; this member is shared |
| Lizard sandbox (API) | `fleet.docker` | member has no Docker daemon |
| Northflank sandbox | `fleet.docker` | member has no Docker daemon |
| Depot runner | `fleet.visibility` | public repositories are off at this provider until the owner turns them on |
| GitHub-hosted runner (private repository) | `fleet.visibility` | provider does not serve public repositories |

<!-- generated:box-full:end -->

### A push to main on a private repository, box full

This private trunk job can use a shared ARC cluster. Jog also qualifies and wins the zero-cost tie with its included minutes.

<!-- generated:private-trunk:start -->
<!-- Generated from the runner routing code by packages/internal/ci/core/scripts/runner-routing-docs.ts. Do not edit by hand. -->

| Rank | Member | Job asks for | Adds to the bill |
| --- | --- | --- | --- |
| 1 | Jog runner | `jog-4vcpu` | $0 (included minutes) |
| 2 | Blacksmith runner | `blacksmith-4vcpu-ubuntu-2404` | $0 (included minutes) |
| 3 | Depot runner | `depot-ubuntu-24.04-4` | $0 (included minutes) |
| 4 | Lizard runner | `lizard-medium-ubuntu-2404` | $0 (included minutes) |
| 5 | Cloudflare Sandbox | `hobo` | $0 (included minutes) |
| 6 | Remote actions-runner-controller scale set | `hobo-arc` | $0 |
| 7 | Agent37 VM instance | `hobo` | $0.01044 |
| 8 | Boat CI runner | `boat` | $0.012 |
| 9 | Boat sandbox (API) | `hobo` | $0.012 |
| 10 | Freestyle VM | `hobo` | $0.08816 |
| 11 | Daytona sandbox (Linux VM) | `hobo` | $0.1104 |
| 12 | Daytona sandbox (container) | `hobo` | $0.1104 |
| 13 | E2B sandbox (Hobby) | `hobo` | $0.1104 |
| 14 | E2B sandbox (Pro) | `hobo` | $0.1104 |
| 15 | Blaxel sandbox | `hobo` | $0.1104 |
| 16 | GitHub-hosted runner (private repository) | `ubuntu-24.04` | $0.12 |
| 17 | Modal Sandbox | `hobo` | $0.15864 |
| 18 | Runloop Devbox | `hobo` | $0.2112 |

| Not chosen | Code | Why |
| --- | --- | --- |
| HoBo box worker | `fleet.capacity` | all 3 slots are in use |
| Box of the agent that opened the pull request | `fleet.docker` | member has no Docker daemon |
| Lizard sandbox (API) | `fleet.docker` | member has no Docker daemon |
| Northflank sandbox | `fleet.docker` | member has no Docker daemon |
| GitHub-hosted runner (public repository) | `fleet.visibility` | this machine class serves public repositories only |

<!-- generated:private-trunk:end -->

### A job that is already waiting

The job is queued on the label `hobo`. A queued job cannot change its label, so every label provider is out with `fleet.label-bound`; only injected capacity can still reach it.

<!-- generated:queued:start -->
<!-- Generated from the runner routing code by packages/internal/ci/core/scripts/runner-routing-docs.ts. Do not edit by hand. -->

| Rank | Member | Job asks for | Adds to the bill |
| --- | --- | --- | --- |
| 1 | Cloudflare Sandbox | `hobo` | $0 (included minutes) |
| 2 | Agent37 VM instance | `hobo` | $0.01044 |
| 3 | Boat sandbox (API) | `hobo` | $0.012 |
| 4 | Freestyle VM | `hobo` | $0.08816 |
| 5 | Daytona sandbox (Linux VM) | `hobo` | $0.1104 |
| 6 | E2B sandbox (Hobby) | `hobo` | $0.1104 |
| 7 | E2B sandbox (Pro) | `hobo` | $0.1104 |
| 8 | Blaxel sandbox | `hobo` | $0.1104 |
| 9 | Modal Sandbox | `hobo` | $0.15864 |
| 10 | Runloop Devbox | `hobo` | $0.2112 |

| Not chosen | Code | Why |
| --- | --- | --- |
| HoBo box worker | `fleet.capacity` | all 3 slots are in use |
| Box of the agent that opened the pull request | `fleet.label-bound` | job is already queued on hobo; this member serves hobo-local-host |
| Remote actions-runner-controller scale set | `fleet.label-bound` | job is already queued on hobo; this member serves hobo-arc |
| Boat CI runner | `fleet.label-bound` | job is already queued on hobo; this member serves boat |
| Jog runner | `fleet.label-bound` | job is already queued on hobo; this member serves jog-4vcpu |
| Daytona sandbox (container) | `fleet.isolation` | job requires a machine nothing else shares; this member is shared |
| Lizard sandbox (API) | `fleet.docker` | member has no Docker daemon |
| Northflank sandbox | `fleet.docker` | member has no Docker daemon |
| Blacksmith runner | `fleet.label-bound` | job is already queued on hobo; this member serves blacksmith-4vcpu-ubuntu-2404 |
| Depot runner | `fleet.label-bound` | job is already queued on hobo; this member serves depot-ubuntu-24.04-4 |
| Lizard runner | `fleet.label-bound` | job is already queued on hobo; this member serves lizard-medium-ubuntu-2404 |
| GitHub-hosted runner (public repository) | `fleet.label-bound` | job is already queued on hobo; this member serves ubuntu-24.04 |
| GitHub-hosted runner (private repository) | `fleet.label-bound` | job is already queued on hobo; this member serves ubuntu-24.04 |

<!-- generated:queued:end -->

### The budget is spent

A $5 budget with $5 committed. Every provider that would add to the bill is refused by the budget policy, and the job falls through to capacity that costs nothing.

<!-- generated:budget-spent:start -->
<!-- Generated from the runner routing code by packages/internal/ci/core/scripts/runner-routing-docs.ts. Do not edit by hand. -->

| Rank | Member | Job asks for | Adds to the bill |
| --- | --- | --- | --- |
| 1 | Blacksmith runner | `blacksmith-4vcpu-ubuntu-2404` | $0 (included minutes) |
| 2 | Lizard runner | `lizard-medium-ubuntu-2404` | $0 (included minutes) |
| 3 | Cloudflare Sandbox | `hobo` | $0 (included minutes) |
| 4 | GitHub-hosted runner (public repository) | `ubuntu-24.04` | $0 |

| Not chosen | Code | Why |
| --- | --- | --- |
| HoBo box worker | `fleet.capacity` | all 3 slots are in use |
| Box of the agent that opened the pull request | `fleet.docker` | member has no Docker daemon |
| Remote actions-runner-controller scale set | `fleet.isolation` | job requires a machine nothing else shares; this member is shared |
| Boat CI runner | `fleet.visibility` | public repositories are off at this provider until the owner turns them on |
| Jog runner | `fleet.visibility` | provider does not serve public repositories |
| Daytona sandbox (container) | `fleet.isolation` | job requires a machine nothing else shares; this member is shared |
| Lizard sandbox (API) | `fleet.docker` | member has no Docker daemon |
| Northflank sandbox | `fleet.docker` | member has no Docker daemon |
| Depot runner | `fleet.visibility` | public repositories are off at this provider until the owner turns them on |
| GitHub-hosted runner (private repository) | `fleet.visibility` | provider does not serve public repositories |
| Boat sandbox (API) | `budget.policy.exhausted` | projected commitments exceed the budget |
| Agent37 VM instance | `budget.policy.exhausted` | projected commitments exceed the budget |
| Modal Sandbox | `budget.policy.exhausted` | projected commitments exceed the budget |
| Daytona sandbox (Linux VM) | `budget.policy.exhausted` | projected commitments exceed the budget |
| E2B sandbox (Hobby) | `budget.policy.exhausted` | projected commitments exceed the budget |
| E2B sandbox (Pro) | `budget.policy.exhausted` | projected commitments exceed the budget |
| Freestyle VM | `budget.policy.exhausted` | projected commitments exceed the budget |
| Blaxel sandbox | `budget.policy.exhausted` | projected commitments exceed the budget |
| Runloop Devbox | `budget.policy.exhausted` | projected commitments exceed the budget |

<!-- generated:budget-spent:end -->

### The box is short of a resource

The box has free slots, but its [host health](/HoBo/ci/host-health/) is critical. It is skipped with `fleet.unhealthy`.

<!-- generated:box-unhealthy:start -->
<!-- Generated from the runner routing code by packages/internal/ci/core/scripts/runner-routing-docs.ts. Do not edit by hand. -->

| Rank | Member | Job asks for | Adds to the bill |
| --- | --- | --- | --- |
| 1 | Blacksmith runner | `blacksmith-4vcpu-ubuntu-2404` | $0 (included minutes) |
| 2 | Lizard runner | `lizard-medium-ubuntu-2404` | $0 (included minutes) |
| 3 | Cloudflare Sandbox | `hobo` | $0 (included minutes) |
| 4 | GitHub-hosted runner (public repository) | `ubuntu-24.04` | $0 |
| 5 | Agent37 VM instance | `hobo` | $0.01044 |
| 6 | Boat sandbox (API) | `hobo` | $0.012 |
| 7 | Freestyle VM | `hobo` | $0.08816 |
| 8 | Daytona sandbox (Linux VM) | `hobo` | $0.1104 |
| 9 | E2B sandbox (Hobby) | `hobo` | $0.1104 |
| 10 | E2B sandbox (Pro) | `hobo` | $0.1104 |
| 11 | Blaxel sandbox | `hobo` | $0.1104 |
| 12 | Modal Sandbox | `hobo` | $0.15864 |
| 13 | Runloop Devbox | `hobo` | $0.2112 |

| Not chosen | Code | Why |
| --- | --- | --- |
| HoBo box worker | `fleet.unhealthy` | member's circuit breaker is open |
| Box of the agent that opened the pull request | `fleet.docker` | member has no Docker daemon |
| Remote actions-runner-controller scale set | `fleet.isolation` | job requires a machine nothing else shares; this member is shared |
| Boat CI runner | `fleet.visibility` | public repositories are off at this provider until the owner turns them on |
| Jog runner | `fleet.visibility` | provider does not serve public repositories |
| Daytona sandbox (container) | `fleet.isolation` | job requires a machine nothing else shares; this member is shared |
| Lizard sandbox (API) | `fleet.docker` | member has no Docker daemon |
| Northflank sandbox | `fleet.docker` | member has no Docker daemon |
| Depot runner | `fleet.visibility` | public repositories are off at this provider until the owner turns them on |
| GitHub-hosted runner (private repository) | `fleet.visibility` | provider does not serve public repositories |

<!-- generated:box-unhealthy:end -->

## Refusal codes

Three families, all stable. The full list with retry guidance is in [Errors & codes](/HoBo/reference/errors/#ci-fleet).

| Family | Raised by | Example |
|---|---|---|
| `fleet.` | Runner routing's own eligibility and ceilings (the prefix is kept for compatibility) | `fleet.capacity` |
| `pricing.` | The pricing engine, with its own code after the prefix | an expired rate |
| `budget.` | The budget policy, with its own code after the prefix | `budget.policy.exhausted` |

## Call it yourself

The balancer is a pure function in `@hobo/ci-core`: no I/O, no clock.

```ts
import { runnerOfferCatalog } from "@hobo/ci-runner-catalog/runner-financial-catalog";
import {
  balanceRunnerProviders,
  runnerAccountExposure,
  runnerBudgetPolicy,
  runnerProvidersFromAccount,
} from "@hobo/ci-core";

const decision = balanceRunnerProviders({
  members: runnerProvidersFromAccount(account, leases, {
    catalog: runnerOfferCatalog,
    poolLabel: "hobo",
    hoboCapacity: verdict.capacity, // optional: the hobo fleet's FleetCapacity
  }),
  demand: {
    id: "acme/app:1001:1:1",
    minutes: 20,
    repository: { visibility: "public", ownerType: "organization" },
    forkPullRequest: false,
    needsDocker: true,
    isolationRequired: true,
  },
  policy: runnerBudgetPolicy(account),
  ...runnerAccountExposure(account, leases),
  now: new Date().toISOString(),
  allowNewProviderAgreements: false,
});

decision.selected; // the best admitted provider, or undefined: the job waits
decision.ranking; // every admitted provider, best first
decision.refusals; // [{ memberId, code, reason }]
```

`runnerProvidersFromAccount` builds the fleet from the offers an account really has. The **offer** supplies what was observed for that account: rate, included minutes, ceiling. The **model** supplies what does not vary by account: rounding, plan fee, eligibility.

## Placement and execution

- Before a job is queued, the planner can compare labels. After GitHub binds the label, only runners serving it can claim the job. Admission checks the account’s objective, active leases and budget.
- Agent37, Modal and Boat sandbox prices can inform a plan. Launching a runner on those sandboxes requires a host driver.
- The box reports its own health.
- A new paid plan requires explicit policy authorization.

## Related

[Providers](/HoBo/ci/providers/) · [Runner routes](/HoBo/ci/route-table/) · [Host health](/HoBo/ci/host-health/) · [Continuous migration](/HoBo/cicd/migration/)
