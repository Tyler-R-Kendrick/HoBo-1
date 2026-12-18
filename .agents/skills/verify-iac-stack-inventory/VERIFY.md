---
name: verify-iac-stack-inventory
description: Verify bounded ownership of IaC stack inventory.
---

# IaC stack inventory

**Property:** A mapping preserves existing stack entries and reports its owned
resources before the stack can be accepted.

## Covered code

- `packages/internal/providers/iac/alchemy/src/bindle.ts` checks the stack inventory.
- `packages/internal/providers/iac/alchemy/test/bindle-isolation.test.ts` exercises ownership.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-iac-stack-inventory
```

The model bounds the inventory to one existing, one owned and one foreign item.
Mutation checks remove ownership, preservation and reporting guards; witnesses
show successful acceptance. It assumes the host observes the completed inventory.
