---
name: verify-iac-build-composition
description: Verify dependency build order and ownership of shared IaC stack bindings.
---

# IaC build composition

**Property:** A mapper builds each primitive after its declared prerequisites,
preserves pre-existing bindings and only adds bindings owned by the current
mapping.

## Covered code

- `packages/internal/providers/iac/alchemy/src/bindle.ts` orders mapper builds and checks
  the completed stack inventory and binding changes.
- `packages/internal/providers/iac/alchemy/test/bindle-build-order.test.ts` and
  `packages/internal/providers/iac/alchemy/test/bindle-isolation.test.ts` exercise the
  implementation's ordering and ownership boundaries.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-iac-build-composition
```

`BuildPrecedence` explores three primitives with fixed prerequisites.
`StackBindings` explores one existing, one owned and one foreign binding.
Mutation checks remove the ordering and ownership guards; witnesses show
successful completion. These bounded abstractions assume the host observes
completed stack changes and do not prove the TypeScript implementation.
