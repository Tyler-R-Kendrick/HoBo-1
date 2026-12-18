---
type: Reference
title: "Pricing in the policy engine"
description: "How the pricing workspace ships in the HoBo policy engine."
tags: [hobo, release, ci, npm, pricing]
---

# Pricing in the policy engine

Pricing shares the [HoBo release train](pipelines.md#npm-publication) and version.
Use `@hobo-labs/engine/pricing` for the model, `/pricing/sync` for synchronization
and `/pricing/allocation` for allocation.

The [pricing checks](../../.github/workflows/pricing-ci.yml) test the internal
`@hobo/economics-pricing` workspace. The [packed consumer scenario](../../scripts/release/financial-sdk-acceptance-child.mts)
checks a quote through the public pricing and broker imports before publication.
