# Route a short job to a sandbox

The same fixed Python calculation runs on a container or a virtual machine. It adds three orders, worth $12, $18 and $9. The relay only returns success when the selected sandbox sends back the verified total. Visitors cannot submit executable code.

## Running it

Select Agent 37, Boat.dev or E2B in the diagram to review its rate and include or exclude it. Open HoBo to set a one-minute spending limit and isolation rule. The initial comparison uses published rates. The separate local Linux check never calls a sandbox provider.

On a static site, choose **Set up providers** and start the desktop companion. The setup link carries the provider exclusions, policy, budget and hosting choice. Enter keys in the companion by selecting each provider. Once you add a key, only eligible providers with keys participate. A run or app switch clears the keys.

The companion contacts each provider directly by default. If you choose a Cloudflare relay under **Router hosting**, that relay receives the eligible keys with the request. Each sandbox provider receives only its own credential. Claiming the relay does not create a sandbox subscription. The providers can charge for compute.

| Provider | What runs | Connection and cleanup |
|---|---|---|
| [Agent 37](https://www.agent37.com/docs/agents-api/quickstart) | Default sandboxed container | Requires a [funded workspace](https://www.agent37.com/docs/agents-api/billing). The relay requests [deletion](https://www.agent37.com/docs/agents-api/instances/delete) even if execution fails. Five minutes of inactivity trigger sleep. Disk charges can continue until deletion. |
| [Boat](https://docs.boat.dev/api/v1) | Small Ubuntu VM | An [anonymous agent](https://docs.boat.dev/agent-auth) must be claimed before it can create a VM. Use a key with create, execute and delete permissions on an active account. The VM has a 60-second lifetime and [deletion](https://docs.boat.dev/data-retention/delete) runs in the background. |
| [E2B](https://docs.e2b.dev/api-reference/sandboxes/create-sandbox-v2) | Code Interpreter microVM | Use an [API key](https://docs.e2b.dev/api-key). The relay uses the Code Interpreter 2.9.1 execution protocol with sandbox-scoped tokens and requests [deletion](https://docs.e2b.dev/api-reference/sandboxes/delete). The sandbox also has a 60-second timeout. |

If the relay cannot verify creation or cleanup, check your provider dashboard before trying again. An interrupted connection can leave a sandbox behind.

## What the budget controls

The example uses HoBo’s [economics calculator](../../../../../../../packages/internal/economics/calculator) to pick the least expensive connected service matching the isolation requirement. Each offer estimates one minute of compute. The source links, observation date and calculation are in [providers.ts](./providers.ts). The estimate excludes subscription fees, wallet top-ups, retained storage and usage outside this request. Actual billing depends on the provider. If no estimate fits, the relay sends no create request.

A provider that explicitly declines creation for access, billing or quota can be skipped. After a timeout, uncertain response or successful creation, routing stops to avoid a second billable job.
