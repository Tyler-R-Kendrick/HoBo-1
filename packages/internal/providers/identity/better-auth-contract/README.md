# Better Auth planning contract

Import `parseBetterAuthConfig` from `@hobo/identity-better-auth-contract` to decode a Better Auth configuration before planning. The configuration requires a registered relational data profile and a signing-secret locator. The parser rejects raw credentials, unknown locator schemes, embedded user information and traversal segments.

`BETTER_AUTH_DESCRIPTOR` declares the HTTP, relational data and secrets ports the implementation pack needs. `assertBetterAuthRuntimeAvailable` reports a missing issuer runtime before execution.

The CUE and Protocol Buffer models in `data-models/` describe the durable configuration record. The contract test replays the interaction in `contracts/pacts/auth-adapter-config-boundary.pact.json`.
