# `@hobo/runners-boat`

Declares a [Boat](https://boat.dev/) golden snapshot and a CI/CD sandbox
forked from it in an Alchemy program:

```ts
import { declareBoatCiCdSnapshotAndSandbox } from "@hobo/runners-boat";

const program = declareBoatCiCdSnapshotAndSandbox({
  snapshot: { id: "Golden", name: "hobo-ci-golden", setupCommands: ["pnpm install"] },
  sandbox: { id: "PrSandbox", name: "pr-42" },
});
```

Sandboxes start with `noEnv: true` and stop after 300 seconds unless
`autoStopSeconds` says otherwise. The Agent37 equivalent is
`declareAgent37CiCdSnapshotAndSandbox` in `@hobo/runners-agent37/alchemy`.

## Contract

HoBo does not call the Boat API itself; Alchemy's Boat provider does.
`contracts/pacts/boat-alchemy.pact.json` therefore models the package's own port,
`planBoatCiCdSandbox`, which decides the snapshot and sandbox settings `declareBoatCiCdSnapshotAndSandbox` passes to Alchemy. Each interaction's request body
is the function's input and its response is the result or the typed rejection.
`test/sandbox-plan-pact.test.ts` replays every interaction against the function.
