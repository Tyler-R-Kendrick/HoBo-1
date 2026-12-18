---
layout: ../../layouts/Docs.astro
title: CI route table
description: "How the fleet planner selects a runner label for each class of CI job."
---

# CI runner routes

GitHub fixes the runner label when a job joins the queue. The fleet planner evaluates a representative job for each class against the account's offers, prices and budget. Its route table shows which label the planner would request.

## Job classes

| Class | Stands for |
|---|---|
| `pr` | A pull request from a branch of the repository |
| `fork` | A pull request from a fork |
| `trunk` | A push, a manual run or a merge-queue build |

With room on the box, the available included minutes put Blacksmith first for eligible pull requests and trunk jobs. Fork jobs keep the fleet label.

<!-- generated:routes-box-free:start -->
<!-- Generated from the runner routing code by packages/internal/ci/core/scripts/runner-routing-docs.ts. Do not edit by hand. -->

```json
{"fork":"hobo","pr":"blacksmith-4vcpu-ubuntu-2404","trunk":"blacksmith-4vcpu-ubuntu-2404"}
```

<!-- generated:routes-box-free:end -->

Filling the box leaves this example’s labels unchanged because the highest-ranked eligible choices still have capacity.

<!-- generated:routes-box-full:start -->
<!-- Generated from the runner routing code by packages/internal/ci/core/scripts/runner-routing-docs.ts. Do not edit by hand. -->

```json
{"fork":"hobo","pr":"blacksmith-4vcpu-ubuntu-2404","trunk":"blacksmith-4vcpu-ubuntu-2404"}
```

<!-- generated:routes-box-full:end -->

The examples use the catalog from the fleet balancing guide. A class keeps its pool label when the selected provider injects a runner or when it must wait for capacity. [Fleet balancing](/HoBo/ci/fleet-balancing/)

## Workflow routing

The box relay writes the current routing slip to `refs/hobo/routing-slip`. The **Route runners** job reads the slip and committed `runnerRouting` settings. Automatic dispatch stops if the slip is missing or unusable. The slip directs work to the fleet, a local box or GitHub-hosted capacity. Paid provider labels in a planner table are projections. Those jobs would need lease accounting before a workflow could charge them to its CI budget.

## Related

[Runner routing](/HoBo/ci/fleet-balancing/) · [Providers](/HoBo/ci/providers/) · [Host health](/HoBo/ci/host-health/)
