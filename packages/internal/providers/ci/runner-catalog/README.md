# Hosted runner catalog

Calculate how many minutes a provider's allowance covers for a particular runner size, apply its runner labels to an order, or pass its offer contracts to HoBo CI.

```ts
import { providerFreeRunnerMinutes } from "@hobo/ci-runner-catalog/provider-allocation";
import { runnerLabelForSize } from "@hobo/ci-runner-catalog/runner-order";

const label = runnerLabelForSize("depot", 8, 1);
if (label) {
  const minutes = providerFreeRunnerMinutes({
    provider: "depot",
    runsOn: label,
    remainingBaseMinutes: 120,
  });
  console.log(label, minutes); // depot-ubuntu-24.04-8 30
}
```

The root and `runner-order` entry points work in the browser. The `runner-order-catalog` entry point also supplies server-side spend and provider health readers. `provider-contracts` exports the registered `githubCiProviders` map and `runner-financial-catalog` exports dated prices and billing models. Use the `@hobo` scope inside this workspace.
