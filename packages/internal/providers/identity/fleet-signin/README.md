# Fleet sign-in providers

Supply `fleetSignInFactories` and `createIdentityAssertionVerifier` to the Fleet Authority composition. The bundle includes OpenID Connect, GitHub OAuth and AT Protocol sign-in. Each adapter handles its authorization flow and identity claims. Register additional factories using the `SignInProviderFactory` port from `@hobo/fleet-core`.
