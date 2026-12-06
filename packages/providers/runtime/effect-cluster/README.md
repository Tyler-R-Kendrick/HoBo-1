# `@hobo/runtime-effect-cluster`

Runs [Effect Cluster](https://effect.website/) through Alchemy:

```ts
import {
  createHoboClusterDatabaseLayer,
  describeFleetClusterTopology,
} from "@hobo/runtime-effect-cluster";

const database = createHoboClusterDatabaseLayer("CLUSTER_DATABASE_URL");
const topology = describeFleetClusterTopology({ stage: "prod", target: "docker" });
```

The database URL is read as a redacted config value; the key must match
`^[A-Z][A-Z0-9_]{1,63}$`. A topology defaults to the `fleet-default` shard
group and two replicas (1 to 64 allowed), and its stage is checked with
`parseYardStage` from `@hobo/yards`.

## Contract

`contracts/pacts/effect-cluster-alchemy.pact.json` models the package's own
topology port, `describeFleetClusterTopology`, because the cluster runner talks
to its database rather than to an HTTP API. Each interaction's request body is a
topology input and its response is the parsed topology or the typed rejection.
`test/topology-pact.test.ts` replays every interaction against the function.
