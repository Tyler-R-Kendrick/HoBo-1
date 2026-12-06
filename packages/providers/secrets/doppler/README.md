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
