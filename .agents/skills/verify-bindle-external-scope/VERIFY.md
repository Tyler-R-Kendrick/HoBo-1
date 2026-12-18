---
name: verify-bindle-external-scope
description: Verify bounded external dependency scope and disclosure.
---

# External dependency scope

**Property:** Application code can obtain only declared external endpoints after
host verification, and access stops after revocation or failed verification.

## Covered code

- `packages/internal/runtime/core/src/bindle-external-host.ts` captures and verifies the scope.
- `packages/internal/runtime/core/src/bindle-resource-grants.ts` validates dependency grants.
- `packages/internal/runtime/core/test/bindle-external-host.test.ts` exercises these boundaries.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-bindle-external-scope
```

The model bounds access to one declared and one unknown external, with revocation,
verification failure and reentrancy. Mutation checks remove disclosure guards;
witnesses show permitted access. It assumes the verifier and captured declaration
are accurate and does not prove network or budget enforcement.
