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
