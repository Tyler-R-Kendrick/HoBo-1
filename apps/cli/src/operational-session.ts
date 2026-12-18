import { hasSecretStoreLocator, ownerStore, workloadOidcOf } from "@hobo/ci";
import type { parseArgv } from "@hobo/commands/argv";
import { constantTimeEqual } from "@hobo/core/constant-time";
import {
	authorizeSession,
	eligibleForInference,
	type InferenceReview,
	type InferenceUse,
	type SessionAuthority,
	type SessionRequest,
} from "@hobo/identity-core";
import { createTrustedVault } from "@hobo-labs/core";
import { localFleetRequest } from "./fleet-local.js";
import { defaultHoboHome } from "./hobo-home.js";
import { loadHoboProfile } from "./hobo-profile.js";
import {
	resolveOidcIssuerConfig,
	verifyProfileToken,
} from "./oidc-device-grant.js";
import { ownerStoreEnvironment } from "./owner-store-env.js";
import {
	DEFAULT_RELAY,
	parseRelayOrigin,
	type RelayConfirmation,
	type RelayOwnerSessions,
	relayFlagOf,
} from "./relay-owner-session.js";

export async function inferenceGrant(input: {
	session: SessionRequest;
	authority: SessionAuthority;
	use: InferenceUse;
	review: () => Promise<InferenceReview | undefined>;
	approve?: (uri: string, code: string) => void;
}) {
	const { session, use, authority } = input;
	const identity = use.account;
	const verify = async (account: string) => {
		if (
			account !== identity ||
			use.account !== identity ||
			use.owner !== session.owner ||
			(session.actor.kind === "agent" && use.mode !== "delegated") ||
			use.tenant !== session.tenant ||
			session.port !== "inference" ||
			session.resource !== use.adapter ||
			session.verb !== "run" ||
			!eligibleForInference(use, await input.review()) ||
			(await authorizeSession(session, authority)) !== "authorized"
		)
			throw new Error("Inference is not authorized for this session.");
	};
	await verify(identity);
	return {
		identity,
		verify,
		...(use.mode === "interactive" && input.approve
			? { approve: input.approve }
			: undefined),
	};
}

type Request = ReturnType<typeof parseArgv>;

async function verifiedOwnerStore(
	family: "ci" | "cd",
	cwd: string,
	env: NodeJS.ProcessEnv,
) {
	const vault = createTrustedVault();
	try {
		const workloadOidc = workloadOidcOf(env);
		const store = await ownerStore(family, vault, {
			cwd,
			env: ownerStoreEnvironment(env),
			noBrowser: true,
			...(workloadOidc ? { workloadOidc } : undefined),
		});
		if (!store.opened) return false;
		await store.opened.port.listVersions(
			family === "ci" ? "HOBO_CI_ACCOUNT_TOKEN" : "HOBO_PULUMI_STATE_KEY",
		);
		return true;
	} finally {
		vault.clear();
	}
}

export async function operationalSession(input: {
	argv: readonly string[];
	request: Request | undefined;
	env: NodeJS.ProcessEnv;
	sessions: RelayOwnerSessions;
	present: (confirmation: RelayConfirmation) => Promise<void>;
	fetch: typeof fetch;
}): Promise<"local" | "relay" | "denied"> {
	const { request, argv, env, sessions, present } = input;
	const verb = request?.verb ?? "fleet";
	if (
		request?.help ||
		(!request && localFleetRequest(argv)) ||
		verb === "doctor" ||
		verb === "recipes" ||
		verb === "plan" ||
		(verb === "identity" &&
			request?.args[0] === "agent" &&
			request.args[1] === "token")
	)
		return "local";
	const unattended = Boolean(
		(env.CI && env.CI !== "false" && env.CI !== "0") ||
			env.GITHUB_ACTIONS === "true",
	);
	if (verb === "login")
		return unattended && !request?.flags.logout ? "denied" : "local";
	try {
		const override =
			verb === "ci" || verb === "cd" ? relayFlagOf(argv) : undefined;
		if (
			env.HOBO_SESSION_MODE !== undefined &&
			env.HOBO_SESSION_MODE !== "required"
		)
			return "denied";
		if (override === undefined && env.HOBO_SESSION_MODE === undefined)
			return "local";
		const origin = parseRelayOrigin(override ?? DEFAULT_RELAY);
		if (override === undefined) {
			const config = resolveOidcIssuerConfig(env);
			if (config) {
				const home = request?.flags.home || defaultHoboHome(env);
				const session = loadHoboProfile(home)?.session;
				if (
					!session ||
					!(await verifyProfileToken(config, session, input.fetch))
				)
					return "denied";
				const current = loadHoboProfile(home)?.session;
				return current !== undefined &&
					constantTimeEqual(current.token, session.token) &&
					current.tenant === session.tenant &&
					current.principal.id === session.principal.id &&
					current.principal.kind === session.principal.kind
					? "local"
					: "denied";
			}
			if (
				request &&
				(verb === "ci" || verb === "cd") &&
				(hasSecretStoreLocator(request.cwd, env) ||
					env.HOBO_SECRET_STORE ||
					workloadOidcOf(env))
			) {
				return (await verifiedOwnerStore(verb, request.cwd, env))
					? "local"
					: "denied";
			}
		}
		if (sessions.held()?.origin === origin) return "relay";
		if (unattended) return "denied";
		await sessions.begin({ origin, present });
		return sessions.held()?.origin === origin ? "relay" : "denied";
	} catch {
		return "denied";
	}
}
