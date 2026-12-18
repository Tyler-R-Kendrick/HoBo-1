# HoBo documentation

**[Route a checkout request](../README.md#quickstart)** to see how HoBo
chooses between two hosts. For a smaller first run, [say hello to Bo](../examples/hello-bindle/README.md)
from a web page backed by a private API. That example runs without Docker.

## Find a guide

| I want to… | Start here |
| --- | --- |
| Choose a host | [Checkout example](../examples/try-site/README.md#route-checkout-by-budget) · [Provider limits](reference/live-provider-matrix.md) · [Pricing inputs](reference/provider-pricing-scorecard.md) |
| Build an app | [SDK contracts](reference/sdk-contracts.md) · [Examples](../examples/README.md) · [Package names](reference/package-namespaces.md) |
| Use the CLI or an agent | [Commands](reference/cli-verbs.md) · [Agent briefing](../apps/site/public/llms.txt) · [Glossary](reference/glossary.md) |
| Run a CI job | [Connect a repo](ci/setup-guide.md) · [Runner order](../packages/internal/ci/core/RUNNER-ORDER.md) · [Test shards](ci/unit-test-shards.md) · [Performance](ci/performance.md) |
| Promote a release | [Release pipelines](release/pipelines.md) · [Pricing releases](release/pipelines-pricing.md) · [CD runbooks](runbooks/cd/index.md) |
| Diagnose a fleet issue | [Fleet runbooks](runbooks/fleet/index.md) · [Get help](../SUPPORT.md) |

## Layout

- [Reference](reference/) covers the [glossary](reference/glossary.md),
  [state machines](reference/state-machines.md) and
  [resolver components](reference/resolver-component-authoring.md).
- [Development](development/) covers [toolchain setup](development/mise.md),
  [agent tools and data sharing](development/agent-tooling.md) and
  [contributions](../CONTRIBUTING.md).
- [CI](ci/), [release](release/) and [runbooks](runbooks/) cover operating
  the services and recovering from failures.

## OKF bundle layout

This directory is the Open Knowledge Format v0.1 bundle root. Keep directory
listings in `index.md` and a nonempty `type` in each concept page’s YAML
frontmatter. Use relative links so they work in a clone.

## Writing and maintaining docs

Keep the reader’s first run short. Put prerequisites and side effects before
the command, then show how to recognize success and recover from a failure.
Use the [idle Bo cutout](../apps/site/public/parallax/bo-idle-cutout.png)
above the README title. Keep the same dark ink and white outline in both themes.

<details>
<summary>README examples and artwork</summary>

Open the README with the infrastructure decision HoBo helps a reader make. Give
HoBo, HoBo CI, and HoBo CD distinct entry points. For each, pair a decision with
something a reader can inspect or run. For placement, show the Station’s Yards,
the budget policy and the request destination when an input changes.
Import configured Yard objects, show how the deployment maps each primitive
and use the endpoint from its resolved outputs. Verify that a user-defined
Yard follows the same path. Name fixture prices, local effects and credentials
required for live operation. Link to the reference for current limitations.

Use the site’s existing artwork at its owning path. Record GIFs from the shipped
interface or executable example. Keep inputs, expected results and the command
available as text. Let readers choose whether to play the recording. Rerun the
example when behavior changes.

[GitHub’s README guidance](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-readmes) · [Accessible images](https://docs.github.com/en/contributing/style-guide-and-content-model/style-guide#images)

Keep setup, support and contribution links close to the task they serve. For
examples of this structure, see how Skills names its audience, formal-math links
each project to a result, and Pulumi puts working code beside its first claim.
[Ponytail’s before/after](https://github.com/DietrichGebert/ponytail#before--after) ·
[Skills setup](https://github.com/mattpocock/skills) ·
[formal-math project index](https://github.com/anthropics/formal-math) ·
[Pulumi’s infrastructure example](https://github.com/pulumi/pulumi) ·
[Dagger’s local workflow](https://github.com/dagger/dagger)

</details>

<details>
<summary>Checks to run before you submit</summary>

- Relative links and anchors pass `pnpm run docs:links`.
- CLI examples use canonical verbs and pass `pnpm run docs:cli-lint`.
- OKF structure passes `pnpm run docs:okf`.
- Required community and maintenance docs pass `pnpm run docs:coverage`.
- Code/tooling changes include a nearby docs change and pass `pnpm run docs:freshness`.

</details>
