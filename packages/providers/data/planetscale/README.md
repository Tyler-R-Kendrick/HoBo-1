# `@hobo/data-planetscale`

Declares a [PlanetScale](https://planetscale.com/) Postgres database and a
branch for the stage in an Alchemy program:

```ts
import { declarePlanetscalePostgresStack } from "@hobo/data-planetscale";

const program = declarePlanetscalePostgresStack({
  databaseId: "HoboPsDb",
  branchId: "HoboPsBranch",
  stage: "pr-42",
});
```

`prod` and `production` use the `main` branch; every other stage uses a
`preview-<stage>` branch created from `main` (`selectDatabaseBranchForStage`
from `@hobo/yards`). The cluster size defaults to `PS_10` on `arm`.

## Contract

HoBo does not call the PlanetScale API itself; Alchemy's PlanetScale provider does.
`contracts/pacts/planetscale-alchemy.pact.json` therefore models the package's own port,
`planPlanetscalePostgresBranch`, which decides the branch, parent branch and cluster settings `declarePlanetscalePostgresStack` passes to Alchemy. Each interaction's request body
is the function's input and its response is the result or the typed rejection.
`test/branch-plan-pact.test.ts` replays every interaction against the function.
