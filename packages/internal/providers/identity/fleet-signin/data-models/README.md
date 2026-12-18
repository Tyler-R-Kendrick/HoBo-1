# Sign-in data models

Fleet Authority stores its configuration in `SignInProviderConfig`. The OIDC adapter reads discovery metadata at the enrolled issuer’s well-known endpoint. The wire schema retains the issuer’s OAuth field names. Additional discovery properties are permitted. [Protobuf](./oidc_discovery.proto) · [CUE](./oidc_discovery.cue) · [Example response](../contracts/oidc-discovery.pact.json)
