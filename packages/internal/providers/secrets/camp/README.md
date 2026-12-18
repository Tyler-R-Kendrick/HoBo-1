# Camp secrets providers

Import a factory from `@hobo/secrets-camp` to use Vault JWT, AWS Secrets Manager or Azure Key Vault. Configure the provider at the application boundary and pass its port to the identity resolver.

```ts
import { createAwsSecretsManagerPort } from "@hobo/secrets-camp";

const secretsPort = createAwsSecretsManagerPort({ region, fetch: signedFetch });
```

The authenticated transport and brokered credentials come from the caller. The fixture path without a transport produces local synthetic material. `createCampSecretsPort` and `createLocalStationSecretsPort` in this package read the existing Camp and Station selections.
