import type { SignInProviderFactory } from "@hobo/fleet-core";
import { createAtprotoSignInProvider } from "./signin/atproto.js";
import { createGithubSignInProvider } from "./signin/github.js";
import { createOidcSignInProvider } from "./signin/oidc.js";

export { createIdentityAssertionVerifier } from "./identity/assertions.js";
export {
	createAtprotoSignInProvider,
	createGithubSignInProvider,
	createOidcSignInProvider,
};

export const fleetSignInFactories: ReadonlyMap<string, SignInProviderFactory> =
	new Map<string, SignInProviderFactory>([
		["oidc", createOidcSignInProvider],
		[
			"github",
			(options) =>
				createGithubSignInProvider({
					...options,
					clientSecret:
						options.clientSecret ??
						(async () => {
							throw new Error("GitHub OAuth requires a client secret");
						}),
				}),
		],
		[
			"atproto",
			(options) =>
				createAtprotoSignInProvider({
					...options,
					authorizationServer: options.issuer,
				}),
		],
	]);
