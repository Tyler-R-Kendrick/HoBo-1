---
type: Reference
title: "Broker delivery policy"
description: "Configure how CD delivers a resolved Broker receipt to a Camp."
tags: [hobo, reference, cd, broker, delivery]
---

# Broker delivery policy

The Broker sends a resolved receipt to HoBo.CD for promotion into a Camp. The
delivery policy selects the reconciler that converges the target.

| Mode | Use |
|---|---|
| `conductor` | The Station or Yard service reaches the target directly. |
| `agent` | An enrolled agent reads the delivery feed outbound from a private network. |
| `publisher` | Argo CD or Flux observes the repository managed by the GitOps publisher. |

Set `reconcilerMode` when authoring a delivery policy. In publisher mode, include
`publisher.target` and optionally `publisher.repository`. The Camp topology owns
the namespace. The policy defaults to manual synchronization with pruning disabled.

```json
{
  "reconcilerMode": "publisher",
  "publisher": { "target": "argo-cd", "repository": "https://git.example/deployments" },
  "syncMode": "manual",
  "prune": false
}
```

The returned ticket identifies the reconciler, target and CD promotion. Publisher
mode also identifies the publisher. CD records convergence when the GitOps engine
reports the target state. For enrollment and topology, see the
[agent runbook](../runbooks/cd/agent.md) and [CD design](../../packages/internal/cd/core/README.md).
