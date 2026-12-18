# `@hobo/secrets-doppler`

Builds the secrets list for an Alchemy stack that reads its configuration from
[Doppler](https://www.doppler.com/):

```ts
import { createHoboDopplerSecrets } from "@hobo/secrets-doppler";

const secrets = createHoboDopplerSecrets({ project: "hobo-auth" });
```

The list starts with `Secrets.ProcessEnv({ disabled: true })`, so ambient
environment variables never reach the stack. `mapStageToDopplerConfig` maps
`prod`/`production` to `prd`, `staging`/`stage` to `stg` and every other stage
to `dev`; `stageConfigMap` overrides individual stages. Stage names are checked
with `parseYardStage` from `@hobo/yards`.

The Doppler service token is read by Alchemy's Doppler provider from its own
credentials, never from this package.

## Contract

HoBo does not call the Doppler API itself; Alchemy's Doppler provider does.
`contracts/pacts/doppler-alchemy.pact.json` therefore models the package's own port,
`mapStageToDopplerConfig`, which decides the Doppler config a stage reads. Each interaction's request body
is the function's input and its response is the result or the typed rejection.
`test/stage-config-pact.test.ts` replays every interaction against the function.
