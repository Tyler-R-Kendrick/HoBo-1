import { create } from "@bufbuild/protobuf";
import type { CommandResult } from "@hobo/commands";
import {
	githubDeployReaderTrust,
	githubDeployTrust,
	githubReaderSubject,
	githubSubjectMismatch,
	type ParsedSecretStoreBinding,
	parseSecretStoreBinding,
	RELAY_SECRET_PATH,
	SecretStoreBindingSchema,
	SecretStoreError,
	updateDeployIdentityTrust,
} from "@hobo/secrets-claim-adapters";
import {
	createInfisicalClient,
	githubActionsJwtSource,
	InfisicalError,
	jwtOidcClaimHints,
	oidcAuth,
	parseInfisicalBinding,
} from "@hobo/secrets-infisical";
import {
	RELAY_DEPLOY_READER_OIDC_AUDIENCE,
	RELAY_DEPLOY_TOKEN_ENTRY,
	RELAY_GITHUB_OIDC_AUDIENCE,
	readRelayDeployToken,
} from "./ci-relay-deploy-credential.js";
import {
	type CiSecretStoreInput,
	loadSecretStoreBinding,
	parseOwnerStoreBinding,
	readSecretStoreBindingText,
	SecretStoreBindingRefusal,
	writeSecretStoreBinding,
} from "./ci-secret-store.js";
import {
	relayRepository,
	resolveDeploySubject,
} from "./ci-secret-store-github.js";
import {
	ensureDeployReader,
	findRelayLayout,
	findRelayVercelTeam,
	RELAY_LAYOUT_NAMES,
	RelayLayoutRefusal,
} from "./ci-secret-store-resolve.js";
import { isJsonString } from "./json.js";

// public-contract: the relay's folder environment (the layout `provision` creates).
export const RELAY_STORE_ENVIRONMENT = "prod";

function data(
	subcommand: string,
	extra: Readonly<{
		missing?: readonly string[];
		binding?: string;
		kind?: string;
		checks?: readonly VerifyCheck[];
		deployTrust?: DeployTrustReport;
		deployCredentialTrust?: DeployTrustReport | undefined;
	}> = {},
) {
	return { command: "ci secret-store", subcommand, ...extra };
}

function text(input: CiSecretStoreInput, key: string): string | undefined {
	const value = input.values[key];
	return isJsonString(value) && value !== "" ? value : undefined;
}

export type DeployTrustReport = Readonly<{
	identity: "hobo-ci-writer" | "hobo-ci-deploy-reader";
	issuer: string;
	audience: string;
	applied: "updated" | "set-in-dashboard";
}>;

// The binding fields connect takes from the owner, by option.
const CONNECT_ID_OPTIONS = [
	"project-id",
	"relay-identity-id",
	"deploy-identity-id",
	"team",
] as const;
type ConnectIdOption = (typeof CONNECT_ID_OPTIONS)[number];
const CONNECT_IDS = {
	"project-id": "projectId",
	"relay-identity-id": "relayIdentityId",
	"deploy-identity-id": "deployIdentityId",
	team: "vercelTeamId",
} as const satisfies Record<ConnectIdOption, keyof ParsedSecretStoreBinding>;

function refusedConnect(code: string, message: string): CommandResult {
	return { ok: false, status: "refused", code, message, data: data("connect") };
}

interface LookedUp {
	readonly ids: Readonly<Partial<Record<ConnectIdOption, string>>>;
	readonly deployProjectId?: string;
	readonly deployCredentialIdentityId?: string;
	readonly session?: string;
}

type Lookup =
	| (LookedUp & { readonly kind: "found" })
	| {
			readonly kind: "refused";
			readonly code: string;
			readonly message: string;
	  };

async function lookUpLayout(
	input: CiSecretStoreInput,
	known: (key: ConnectIdOption) => string | undefined,
	knownDeploy: boolean,
): Promise<Lookup> {
	const missingIds = CONNECT_ID_OPTIONS.filter(
		(key) => key !== "team" && known(key) === undefined,
	);
	const missingTeam = known("team") === undefined;
	if (missingIds.length === 0 && knownDeploy && !missingTeam)
		return { kind: "found", ids: {} };
	let team: string | undefined;
	if (missingTeam && input.credentials !== undefined) {
		const token = await readRelayDeployToken({
			ownerCredentials: input.credentials,
		});
		if (token.ok)
			team = await findRelayVercelTeam({
				token: token.token,
				...(input.fetch !== undefined ? { fetch: input.fetch } : undefined),
			}).catch(() => undefined);
	}
	if (
		(missingIds.length === 0 && knownDeploy) ||
		input.ownerInfisicalSession === undefined
	)
		return { kind: "found", ids: team !== undefined ? { team } : {} };
	const signedIn = await input.ownerInfisicalSession();
	if (!signedIn.ok)
		return { kind: "refused", code: signedIn.code, message: signedIn.message };
	try {
		const found = await findRelayLayout({
			siteUrl: text(input, "site-url") ?? "https://app.infisical.com",
			session: signedIn.session,
			...(input.fetch !== undefined ? { fetch: input.fetch } : undefined),
		});
		return {
			kind: "found",
			session: signedIn.session,
			ids: {
				...(found.projectId !== undefined
					? { "project-id": found.projectId }
					: undefined),
				...(found.relayIdentityId !== undefined
					? { "relay-identity-id": found.relayIdentityId }
					: undefined),
				...(found.deployIdentityId !== undefined
					? { "deploy-identity-id": found.deployIdentityId }
					: undefined),
				...(team !== undefined ? { team } : undefined),
			},
			...(found.deployProjectId !== undefined
				? { deployProjectId: found.deployProjectId }
				: undefined),
			...(found.deployCredentialIdentityId !== undefined
				? { deployCredentialIdentityId: found.deployCredentialIdentityId }
				: undefined),
		};
	} catch (error) {
		if (error instanceof RelayLayoutRefusal)
			return { kind: "refused", code: error.code, message: error.message };
		throw error;
	}
}

export async function runCiSecretStoreConnect(
	input: CiSecretStoreInput,
): Promise<CommandResult> {
	const credentialFetch = input.credentialFetch ?? input.fetch;
	let existingText: string | undefined;
	try {
		existingText = await readSecretStoreBindingText(input.bindingStore);
	} catch (error) {
		if (error instanceof SecretStoreBindingRefusal)
			return refusedConnect(error.code, error.message);
		throw error;
	}
	let existing: ParsedSecretStoreBinding | undefined;
	if (existingText !== undefined)
		try {
			existing = parseOwnerStoreBinding(existingText);
		} catch (error) {
			if (!(error instanceof SecretStoreBindingRefusal)) throw error;
			if (input.values.yes !== true)
				return refusedConnect(
					error.code,
					`${error.message} Pass --yes to replace it.`,
				);
		}
	const known = (key: ConnectIdOption) =>
		text(input, key) || existing?.[CONNECT_IDS[key]] || undefined;
	const knownDeployProject =
		text(input, "deploy-project-id") ?? existing?.deployProjectId;
	const knownReader =
		text(input, "deploy-credential-identity-id") ??
		existing?.deployCredentialIdentityId;
	const lookup = await lookUpLayout(
		input,
		known,
		knownDeployProject !== undefined && knownReader !== undefined,
	);
	if (lookup.kind === "refused")
		return refusedConnect(lookup.code, lookup.message);
	const given = (key: ConnectIdOption) => known(key) ?? lookup.ids[key];
	let deployProjectId = knownDeployProject ?? lookup.deployProjectId ?? "";
	const relayIdentityId = given("relay-identity-id") ?? "";
	const deployIdentityId = given("deploy-identity-id") ?? "";
	let deployCredentialIdentityId =
		knownReader ?? lookup.deployCredentialIdentityId ?? "";
	const makeReader =
		lookup.session !== undefined &&
		(deployProjectId === "" || deployCredentialIdentityId === "");
	const hasDeployCredential =
		makeReader || deployProjectId !== "" || deployCredentialIdentityId !== "";
	const missing = [
		...(!makeReader &&
		(deployProjectId === "") !== (deployCredentialIdentityId === "")
			? ([
					...(deployProjectId === "" ? (["deploy-project-id"] as const) : []),
					...(deployCredentialIdentityId === ""
						? (["deploy-credential-identity-id"] as const)
						: []),
				] as const)
			: []),
		...CONNECT_ID_OPTIONS.filter((key) => given(key) === undefined),
	];
	if (
		deployCredentialIdentityId !== "" &&
		(deployCredentialIdentityId === deployIdentityId ||
			deployCredentialIdentityId === relayIdentityId)
	)
		return refusedConnect(
			"HOBO_CI_SECRET_STORE_BINDING_INVALID",
			"hobo-ci-deploy-reader must be a different identity from both hobo-ci-writer and hobo-ci-relay; the writer's identity would read the deploy token with the writer's privileges, and the relay's would reach it from the relay's sign-in.",
		);
	if (missing.length > 0 && lookup.session !== undefined)
		return refusedConnect(
			"HOBO_CI_SECRET_STORE_LAYOUT_MISSING",
			`Your Infisical organization has no ${missing
				.map(
					(key) =>
						({
							"project-id": RELAY_LAYOUT_NAMES.project,
							"relay-identity-id": RELAY_LAYOUT_NAMES.relayIdentity,
							"deploy-identity-id": RELAY_LAYOUT_NAMES.writerIdentity,
							team: `Vercel team holding the ${RELAY_LAYOUT_NAMES.project} project (run hobo cd up first)`,
							"deploy-project-id": RELAY_LAYOUT_NAMES.deployProject,
							"deploy-credential-identity-id":
								RELAY_LAYOUT_NAMES.readerIdentity,
						})[key],
				)
				.join(
					", ",
				)}: HoBo found the rest by name. Create what is missing under exactly that name and run again.`,
		);
	if (missing.length > 0)
		return {
			ok: false,
			status: "usage",
			code: "HOBO_CI_SECRET_STORE_USAGE",
			message: `hobo ci secret-store connect needs ${missing.map((key) => `--${key}`).join(", ")} (identifiers from the Infisical dashboard and the Vercel team id; none is a secret${deployProjectId === "" ? "; the deploy project must be a project other than the relay's, because Infisical project roles cover the whole project and a folder inside the relay's project cannot keep the relay's identity from reading the deploy credential" : ""}).`,
			data: data("connect", { missing }),
		};
	const repository = await relayRepository(input.cwd, input.values);
	if (repository === undefined)
		return {
			ok: false,
			status: "usage",
			code: "HOBO_CI_SECRET_STORE_USAGE",
			message:
				"hobo ci secret-store connect needs --repo <owner/name> (or the relay Yard's repository): the deploy identity trusts that repository's GitHub OIDC tokens.",
			data: data("connect", { missing: ["repo"] }),
		};
	let binding: ParsedSecretStoreBinding;
	let trust: ReturnType<typeof githubDeployTrust>;
	let readerTrust: ReturnType<typeof githubDeployReaderTrust>;
	try {
		const subject = await resolveDeploySubject({
			repository,
			credentials: input.credentials,
			...(credentialFetch !== undefined
				? { fetch: credentialFetch }
				: undefined),
		});
		trust = githubDeployTrust(subject);
		readerTrust = githubDeployReaderTrust(subject);
		if (makeReader && lookup.session !== undefined) {
			const made = await ensureDeployReader({
				siteUrl: text(input, "site-url") ?? "https://app.infisical.com",
				session: lookup.session,
				found: {
					...(deployProjectId !== "" ? { deployProjectId } : undefined),
					...(deployCredentialIdentityId !== ""
						? { deployCredentialIdentityId }
						: undefined),
				},
				readerTrust,
				...(input.fetch !== undefined ? { fetch: input.fetch } : undefined),
			});
			deployProjectId = made.deployProjectId;
			deployCredentialIdentityId = made.deployCredentialIdentityId;
		}
		binding = parseSecretStoreBinding(
			create(SecretStoreBindingSchema, {
				// A repair keeps what the store is; a first connect is an attach.
				kind: existing?.kind ?? "infisical-cloud-attach",
				endpoint:
					text(input, "site-url") ??
					existing?.endpoint ??
					"https://app.infisical.com",
				projectId: given("project-id") ?? "",
				deployProjectId,
				environment:
					text(input, "environment") ??
					existing?.environment ??
					RELAY_STORE_ENVIRONMENT,
				secretPath: RELAY_SECRET_PATH,
				relayIdentityId: given("relay-identity-id") ?? "",
				deployIdentityId,
				deployCredentialIdentityId,
				vercelTeamId: given("team") ?? "",
				claimBundleId:
					existing?.claimBundleId ??
					`secret-store:hobo-ci-relay:connect-${input.now?.() ?? Date.now()}`,
				claimState: existing?.claimState ?? "claimed",
				deployOidcSubject: trust.subject,
			}),
		);
	} catch (error) {
		if (error instanceof SecretStoreBindingRefusal)
			return refusedConnect(error.code, error.message);
		if (error instanceof RelayLayoutRefusal)
			return refusedConnect(error.code, error.message);
		if (error instanceof InfisicalError)
			return refusedConnect(
				"HOBO_CI_SECRET_STORE_API",
				`Infisical refused setting up ${RELAY_LAYOUT_NAMES.readerIdentity} in ${RELAY_LAYOUT_NAMES.deployProject}: ${error.message}`,
			);
		if (error instanceof SecretStoreError)
			return refusedConnect(
				error.code === "SECRET_STORE_OIDC_SUBJECT_UNRESOLVED"
					? "HOBO_CI_SECRET_STORE_OIDC_SUBJECT_UNRESOLVED"
					: error.code === "SECRET_STORE_INVALID"
						? "HOBO_CI_SECRET_STORE_BINDING_INVALID"
						: error.code,
				error.message,
			);
		return refusedConnect(
			"HOBO_CI_SECRET_STORE_BINDING_INVALID",
			"Those ids do not make a valid binding: distinct relay, writer and deploy-credential identities, a deploy project other than the relay's, ids of letters, digits, - and _, an https origin, and a team_ id.",
		);
	}
	const sameStore =
		existing !== undefined &&
		existing.endpoint === binding.endpoint &&
		existing.projectId === binding.projectId &&
		existing.deployProjectId === binding.deployProjectId &&
		existing.relayIdentityId === binding.relayIdentityId &&
		existing.deployIdentityId === binding.deployIdentityId &&
		existing.deployCredentialIdentityId === binding.deployCredentialIdentityId;
	if (existingText !== undefined && !sameStore && input.values.yes !== true)
		return refusedConnect(
			"HOBO_CI_SECRET_STORE_BINDING_EXISTS",
			"Your secret store already holds a binding for other ids. Pass --yes to replace it, or re-run without ids to repair its deploy trust.",
		);

	const trustUpdates = [
		...(hasDeployCredential
			? [
					{
						identity: "hobo-ci-deploy-reader",
						identityId: binding.deployCredentialIdentityId,
						trust: readerTrust,
					},
				]
			: []),
		{
			identity: "hobo-ci-writer",
			identityId: binding.deployIdentityId,
			trust,
		},
	] as const;
	const ownerToken = input.env.INFISICAL_TOKEN ?? "";
	const repairToken = ownerToken || lookup.session || "";
	if (repairToken !== "") {
		const updated: string[] = [];
		for (const update of trustUpdates)
			try {
				await updateDeployIdentityTrust({
					siteUrl: binding.endpoint,
					ownerAccessToken: repairToken,
					deployIdentityId: update.identityId,
					trust: update.trust,
					...(credentialFetch !== undefined
						? { fetch: credentialFetch }
						: undefined),
				});
				updated.push(update.identity);
			} catch (error) {
				if (!(error instanceof SecretStoreError)) throw error;
				return refusedConnect(
					error.code,
					`${error.message}. Updated: ${updated.length === 0 ? "none" : updated.join(", ")}. Not updated: ${update.identity}. ${
						update.identity === "hobo-ci-deploy-reader"
							? "Check that the id is the reader identity's (a typo'd id is a 404 here) and that it has OIDC Auth, then re-run with the corrected --deploy-credential-identity-id"
							: "Check that the id has OIDC Auth, then re-run"
					}; the binding in your secret store was not changed.`,
				);
			}
	}
	const applied = repairToken !== "" ? "updated" : "set-in-dashboard";
	const deployTrust: DeployTrustReport = {
		identity: "hobo-ci-writer",
		issuer: trust.issuer,
		audience: trust.audiences.join(","),
		applied,
	};
	const deployCredentialTrust: DeployTrustReport | undefined =
		hasDeployCredential
			? {
					identity: "hobo-ci-deploy-reader",
					issuer: readerTrust.issuer,
					audience: readerTrust.audiences.join(","),
					applied,
				}
			: undefined;
	let written: string;
	try {
		written = await writeSecretStoreBinding(input.bindingStore, binding);
	} catch (error) {
		if (error instanceof SecretStoreBindingRefusal)
			return refusedConnect(error.code, error.message);
		throw error;
	}
	const trusted = [
		"hobo-ci-writer",
		...(deployCredentialTrust !== undefined ? ["hobo-ci-deploy-reader"] : []),
	].join(" and ");
	const trustLine =
		applied === "updated"
			? `Updated the OIDC trust of ${trusted} in place to the repository's protected-environment subjects and claims.`
			: `${trusted} still need OIDC Auth trust for the repository's protected-environment subjects: re-run this command with your own Infisical sign-in and HoBo sets it for you, without showing the values.`;
	return {
		ok: true,
		status: "connected",
		code: "HOBO_CI_SECRET_STORE_CONNECTED",
		message: `Wrote the coordinates to your secret store as ${written}; they are never committed or shown. ${trustLine} Then run hobo ci secret-store verify where each identity can sign in.`,
		data: data("connect", {
			binding: written,
			kind: binding.kind,
			deployTrust,
			deployCredentialTrust,
		}),
	};
}

export type VerifyCheck = Readonly<{
	identity: string;
	method: string;
	result: "pass" | "fail" | "not-run";
	detail: string;
}>;

function oidcHintSuffix(jwt: string | undefined): string {
	if (jwt === undefined) return "";
	const hints = jwtOidcClaimHints(jwt);
	const parts: string[] = [];
	if (hints.aud !== undefined) parts.push(`oidc_aud=${hints.aud}`);
	return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

/**
 * When a denied login's token carries a subject the trust does not, say so
 * and name the repair. The subject is an identifier, not a secret.
 */
function subjectRepairSuffix(
	error: Error,
	jwt: string | undefined,
	trustedSubject: string,
): string {
	if (
		!(error instanceof InfisicalError) ||
		error.code !== "login-denied" ||
		jwt === undefined
	)
		return "";
	const sub = jwtOidcClaimHints(jwt).sub;
	const why =
		sub === undefined ? undefined : githubSubjectMismatch(sub, trustedSubject);
	return why === undefined
		? ""
		: ` — ${why}: re-run hobo ci secret-store connect to repair the deploy identities' OIDC trust`;
}

function infisicalFailure(error: Error): string {
	return error instanceof InfisicalError
		? `infisical ${error.code}${error.status === undefined ? "" : ` (HTTP ${error.status})`}`
		: "a failure that is not an Infisical answer";
}

async function forbiddenListing(
	run: () => ReturnType<
		ReturnType<typeof createInfisicalClient>["listSecretNames"]
	>,
): Promise<"listed" | "refused" | "unproven"> {
	try {
		await run();
		return "listed";
	} catch (error) {
		return error instanceof InfisicalError &&
			error.code === "forbidden" &&
			error.status === 403
			? "refused"
			: "unproven";
	}
}

type ScopeRefusal = Readonly<{ refused: boolean; why: string }>;

async function refusedScope(
	run: () => Promise<object | undefined>,
): Promise<ScopeRefusal> {
	try {
		await run();
		return { refused: false, why: "the store answered the request" };
	} catch (error) {
		return {
			refused:
				error instanceof InfisicalError &&
				error.code === "forbidden" &&
				error.status === 403,
			why:
				error instanceof Error
					? infisicalFailure(error)
					: "a failure that is not an Infisical answer",
		};
	}
}

function scopeNotProven(probe: string, refusal: ScopeRefusal): string {
	return `${probe} ${
		refusal.refused === false &&
		refusal.why === "the store answered the request"
			? "was answered, not refused with HTTP 403"
			: `ended in ${refusal.why} instead of HTTP 403`
	}`;
}

type MembershipAbsence = Readonly<{ absent: boolean; why: string }>;

async function absentMembership(
	run: () => Promise<object>,
): Promise<MembershipAbsence> {
	try {
		await run();
		return { absent: false, why: "the store returned a membership" };
	} catch (error) {
		return {
			absent:
				error instanceof InfisicalError &&
				error.code === "not-found" &&
				error.status === 404,
			why:
				error instanceof Error
					? infisicalFailure(error)
					: "a failure that is not an Infisical answer",
		};
	}
}

function membershipNotProven(absence: MembershipAbsence): string {
	return absence.absent === false &&
		absence.why === "the store returned a membership"
		? "exists instead of being absent with HTTP 404"
		: `could not be proved absent: ${absence.why} instead of HTTP 404`;
}

function protectedJobBoundary(
	expectedSubject: string | undefined,
	tokenSubject: string | undefined,
	identity: string,
	environment: string,
): string | undefined {
	if (expectedSubject !== undefined && tokenSubject === expectedSubject)
		return undefined;
	if (expectedSubject === undefined)
		return `the binding records no writer protected-environment subject to derive the ${identity} trust from; re-run hobo ci secret-store connect to record it`;
	return `the job's GitHub OIDC subject ${tokenSubject === undefined ? "is unreadable" : "is not the one"} ${identity} trusts: this check must run in the protected ${environment} environment job of relay-deploy.yml on main`;
}

async function readerRead(
	store: ParsedSecretStoreBinding,
	client: () => ReturnType<typeof createInfisicalClient>,
	workloadJwt: () => Promise<string>,
): Promise<VerifyCheck> {
	const identity = "hobo-ci-deploy-reader";
	const identityId = store.deployCredentialIdentityId;
	const method = "GitHub Actions OIDC";
	let session: ReturnType<typeof createInfisicalClient> | undefined;
	let obtainedJwt: string | undefined;
	try {
		const jwt = await workloadJwt();
		obtainedJwt = jwt;
		const boundary = protectedJobBoundary(
			githubReaderSubject(store.deployOidcSubject),
			jwtOidcClaimHints(jwt).sub,
			identity,
			"hobo-ci-deploy",
		);
		if (boundary !== undefined)
			return { identity, method, result: "fail", detail: boundary };
		const active = client();
		session = active;
		await active.getSecret(RELAY_DEPLOY_TOKEN_ENTRY);
		const membership = await active.readProjectIdentity(identityId);
		if (membership.roles.length !== 1 || membership.roles[0] !== "viewer")
			return {
				identity,
				method,
				result: "fail",
				detail: `signed in and read ${RELAY_DEPLOY_TOKEN_ENTRY}, but its deploy-project membership is not exactly Viewer; remove every write-capable, administrator, custom, or temporary role`,
			};
		const relayProject = active.forBinding(
			parseInfisicalBinding({
				siteUrl: store.endpoint,
				projectId: store.projectId,
				environment: store.environment,
				secretPath: store.secretPath,
			}),
		);
		let relayFolderWhy = "";
		const relayFolder = await forbiddenListing(async () => {
			try {
				return await relayProject.listSecretNames();
			} catch (error) {
				relayFolderWhy =
					error instanceof Error
						? infisicalFailure(error)
						: "a failure that is not an Infisical answer";
				throw error;
			}
		});
		if (relayFolder === "listed")
			return {
				identity,
				method,
				result: "fail",
				detail: `signed in and read ${RELAY_DEPLOY_TOKEN_ENTRY}, but it can also list the relay folder ${store.secretPath}: scope the reader's grant read-only to the deploy project only`,
			};
		if (relayFolder === "unproven")
			return {
				identity,
				method,
				result: "fail",
				detail: `signed in and read ${RELAY_DEPLOY_TOKEN_ENTRY}, but the attempt to list the relay folder ${store.secretPath} ended in ${relayFolderWhy} instead of HTTP 403, so the reader's scope is unproven`,
			};
		const directRead = await refusedScope(() =>
			relayProject.getSecret(RELAY_DEPLOY_TOKEN_ENTRY),
		);
		if (!directRead.refused)
			return {
				identity,
				method,
				result: "fail",
				detail: `signed in and read ${RELAY_DEPLOY_TOKEN_ENTRY}, but the direct read of ${RELAY_DEPLOY_TOKEN_ENTRY} in the relay project ${scopeNotProven("it", directRead)}: the reader's scope is unproven, because a listing refusal alone does not refuse a direct read`,
			};
		const relayMembership = await absentMembership(() =>
			relayProject.readProjectIdentity(identityId),
		);
		if (!relayMembership.absent)
			return {
				identity,
				method,
				result: "fail",
				detail: `signed in and read ${RELAY_DEPLOY_TOKEN_ENTRY}, but the reader's relay-project membership ${membershipNotProven(relayMembership)}: remove the reader's relay-project membership`,
			};
		return {
			identity,
			method,
			result: "pass",
			detail: `signed in, read ${RELAY_DEPLOY_TOKEN_ENTRY}, confirmed Viewer-only deploy-project membership and no relay-project membership, and was refused the relay folder ${store.secretPath} and its ${RELAY_DEPLOY_TOKEN_ENTRY} read with HTTP 403`,
		};
	} catch (error) {
		return {
			identity,
			method,
			result: "fail",
			detail:
				(error instanceof InfisicalError
					? infisicalFailure(error)
					: "the sign-in, credential read, or role check could not run") +
				oidcHintSuffix(obtainedJwt) +
				(error instanceof Error
					? subjectRepairSuffix(error, obtainedJwt, store.deployOidcSubject)
					: ""),
		};
	} finally {
		await session?.revoke().catch(() => undefined);
	}
}

async function writerSignIn(
	store: ParsedSecretStoreBinding,
	client: () => ReturnType<typeof createInfisicalClient>,
	workloadJwt: () => Promise<string>,
): Promise<VerifyCheck> {
	const identity = "hobo-ci-writer";
	const identityId = store.deployIdentityId;
	const method = "GitHub Actions OIDC";
	let session: ReturnType<typeof createInfisicalClient> | undefined;
	let obtainedJwt: string | undefined;
	try {
		const jwt = await workloadJwt();
		obtainedJwt = jwt;
		const boundary = protectedJobBoundary(
			store.deployOidcSubject,
			jwtOidcClaimHints(jwt).sub,
			identity,
			"hobo-ci-app-credentials",
		);
		if (boundary !== undefined)
			return { identity, method, result: "fail", detail: boundary };
		const active = client();
		session = active;
		await active.signIn();
		if (store.deployProjectId === "")
			return {
				identity,
				method,
				result: "pass",
				detail: "signed in; no deploy credential project is configured",
			};
		const deployProject = active.forBinding(
			parseInfisicalBinding({
				siteUrl: store.endpoint,
				projectId: store.deployProjectId,
				environment: store.environment,
				secretPath: "/",
			}),
		);
		const listing = await forbiddenListing(() =>
			deployProject.listSecretNames(),
		);
		if (listing !== "refused")
			return {
				identity,
				method,
				result: "fail",
				detail:
					listing === "listed"
						? "signed in, but it can list the deploy credential project; remove the writer's membership there"
						: "signed in, but deploy-project isolation was not answered with HTTP 403",
			};
		const directRead = await refusedScope(() =>
			deployProject.getSecret(RELAY_DEPLOY_TOKEN_ENTRY),
		);
		if (!directRead.refused)
			return {
				identity,
				method,
				result: "fail",
				detail: `signed in, but the direct read of ${RELAY_DEPLOY_TOKEN_ENTRY} in the deploy credential project ${scopeNotProven("it", directRead)}: remove the writer's membership there`,
			};
		const membership = await absentMembership(() =>
			deployProject.readProjectIdentity(identityId),
		);
		if (!membership.absent)
			return {
				identity,
				method,
				result: "fail",
				detail: `signed in, but the writer's deploy-project membership ${membershipNotProven(membership)}: remove the writer's membership there`,
			};
		return {
			identity,
			method,
			result: "pass",
			detail: `signed in, confirmed no deploy-project membership, and was refused the deploy credential project's listing and ${RELAY_DEPLOY_TOKEN_ENTRY} read with HTTP 403`,
		};
	} catch (error) {
		return {
			identity,
			method,
			result: "fail",
			detail:
				(error instanceof InfisicalError
					? infisicalFailure(error)
					: "the sign-in or isolation check could not run") +
				oidcHintSuffix(obtainedJwt) +
				(error instanceof Error
					? subjectRepairSuffix(error, obtainedJwt, store.deployOidcSubject)
					: ""),
		};
	} finally {
		await session?.revoke().catch(() => undefined);
	}
}

async function relayRead(
	store: ParsedSecretStoreBinding,
	client: () => ReturnType<typeof createInfisicalClient>,
): Promise<VerifyCheck> {
	const identity = "hobo-ci-relay";
	const identityId = store.relayIdentityId;
	const method = "Vercel OIDC";
	let session: ReturnType<typeof createInfisicalClient> | undefined;
	try {
		const active = client();
		session = active;
		const names = await active.listSecretNames();
		if (store.deployProjectId === "")
			return {
				identity,
				method,
				result: "pass",
				detail: `signed in and listed ${names.length} relay secret name(s); no deploy credential project is configured`,
			};
		const deployProject = active.forBinding(
			parseInfisicalBinding({
				siteUrl: store.endpoint,
				projectId: store.deployProjectId,
				environment: store.environment,
				secretPath: "/",
			}),
		);
		const listing = await forbiddenListing(() =>
			deployProject.listSecretNames(),
		);
		if (listing !== "refused")
			return {
				identity,
				method,
				result: "fail",
				detail:
					listing === "listed"
						? "signed in and listed the relay folder, but it can also list the deploy credential project; remove the relay identity's membership there"
						: "signed in and listed the relay folder, but deploy-project isolation was not answered with HTTP 403",
			};
		const directRead = await refusedScope(() =>
			deployProject.getSecret(RELAY_DEPLOY_TOKEN_ENTRY),
		);
		if (!directRead.refused)
			return {
				identity,
				method,
				result: "fail",
				detail: `signed in and listed the relay folder, but the direct read of ${RELAY_DEPLOY_TOKEN_ENTRY} in the deploy credential project ${scopeNotProven("it", directRead)}: remove the relay identity's membership there`,
			};
		const membership = await absentMembership(() =>
			deployProject.readProjectIdentity(identityId),
		);
		if (!membership.absent)
			return {
				identity,
				method,
				result: "fail",
				detail: `signed in and listed the relay folder, but the relay identity's deploy-project membership ${membershipNotProven(membership)}: remove the relay identity's membership there`,
			};
		return {
			identity,
			method,
			result: "pass",
			detail: `signed in and listed ${names.length} relay secret name(s), confirmed no deploy-project membership, and was refused the deploy credential project's listing and ${RELAY_DEPLOY_TOKEN_ENTRY} read with HTTP 403`,
		};
	} catch (error) {
		return {
			identity,
			method,
			result: "fail",
			detail:
				error instanceof InfisicalError
					? infisicalFailure(error)
					: "the sign-in or isolation check could not run",
		};
	} finally {
		await session?.revoke().catch(() => undefined);
	}
}

export async function runCiSecretStoreVerify(
	input: CiSecretStoreInput,
): Promise<CommandResult> {
	const credentialFetch = input.credentialFetch ?? input.fetch;
	let binding: ParsedSecretStoreBinding | undefined;
	try {
		binding = await loadSecretStoreBinding(input.bindingStore);
	} catch (error) {
		return {
			ok: false,
			status: "refused",
			code:
				error instanceof SecretStoreBindingRefusal
					? error.code
					: "HOBO_CI_SECRET_STORE_BINDING_INVALID",
			message:
				error instanceof SecretStoreBindingRefusal
					? error.message
					: "The binding in your secret store could not be read.",
			data: data("verify"),
		};
	}
	if (binding === undefined)
		return {
			ok: false,
			status: "refused",
			code: "HOBO_CI_SECRET_STORE_NOT_CONNECTED",
			message:
				"Your secret store holds no relay binding: connect a store first (hobo ci secret-store connect through the owner hand-off).",
			data: data("verify"),
		};
	const store = binding;
	const selectedIdentity = text(input, "identity");
	if (
		selectedIdentity !== undefined &&
		!["reader", "writer", "relay"].includes(selectedIdentity)
	)
		return {
			ok: false,
			status: "usage",
			code: "HOBO_CI_SECRET_STORE_USAGE",
			message: "--identity must be reader, writer, or relay.",
			data: data("verify"),
		};
	const env = input.env;
	const checks: VerifyCheck[] = [];
	const inActions =
		(env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "") !== "" &&
		(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "") !== "";
	const githubJwt = githubActionsJwtSource({
		env,
		audience: RELAY_DEPLOY_READER_OIDC_AUDIENCE,
		...(credentialFetch !== undefined ? { fetch: credentialFetch } : undefined),
	});
	const writerJwt = githubActionsJwtSource({
		env,
		audience: RELAY_GITHUB_OIDC_AUDIENCE,
		...(credentialFetch !== undefined ? { fetch: credentialFetch } : undefined),
	});
	let githubWorkloadJwt: string | undefined;
	const memoGithubJwt = async () => {
		if (githubWorkloadJwt === undefined) githubWorkloadJwt = await githubJwt();
		return githubWorkloadJwt;
	};
	let writerWorkloadJwt: string | undefined;
	const memoWriterJwt = async () => {
		if (writerWorkloadJwt === undefined) writerWorkloadJwt = await writerJwt();
		return writerWorkloadJwt;
	};
	checks.push(
		selectedIdentity === "writer" ||
			selectedIdentity === "relay" ||
			store.deployProjectId === ""
			? {
					identity: "hobo-ci-deploy-reader",
					method: "GitHub Actions OIDC",
					result: "not-run",
					detail:
						store.deployProjectId === ""
							? "no deploy credential project is configured"
							: `not selected by --identity ${selectedIdentity}`,
				}
			: !inActions
				? {
						identity: "hobo-ci-deploy-reader",
						method: "GitHub Actions OIDC",
						result: "not-run",
						detail:
							"needs the protected hobo-ci-deploy GitHub Actions job with id-token: write on main",
					}
				: await readerRead(
						store,
						() =>
							createInfisicalClient({
								binding: parseInfisicalBinding({
									siteUrl: store.endpoint,
									projectId: store.deployProjectId,
									environment: store.environment,
									secretPath: "/",
								}),
								auth: oidcAuth({
									identityId: store.deployCredentialIdentityId,
									jwt: memoGithubJwt,
								}),
								...(credentialFetch !== undefined
									? { fetch: credentialFetch }
									: undefined),
								...(input.sleep !== undefined
									? { sleep: input.sleep }
									: undefined),
							}),
						memoGithubJwt,
					),
	);
	checks.push(
		selectedIdentity === "reader" || selectedIdentity === "relay"
			? {
					identity: "hobo-ci-writer",
					method: "GitHub Actions OIDC",
					result: "not-run",
					detail: `not selected by --identity ${selectedIdentity}`,
				}
			: !inActions
				? {
						identity: "hobo-ci-writer",
						method: "GitHub Actions OIDC",
						result: "not-run",
						detail:
							"needs the protected hobo-ci-app-credentials GitHub Actions job with id-token: write on main",
					}
				: await writerSignIn(
						store,
						() =>
							createInfisicalClient({
								binding: parseInfisicalBinding({
									siteUrl: store.endpoint,
									projectId: store.projectId,
									environment: store.environment,
									secretPath: store.secretPath,
								}),
								auth: oidcAuth({
									identityId: store.deployIdentityId,
									jwt: memoWriterJwt,
								}),
								...(credentialFetch !== undefined
									? { fetch: credentialFetch }
									: undefined),
								...(input.sleep !== undefined
									? { sleep: input.sleep }
									: undefined),
							}),
						memoWriterJwt,
					),
	);
	const vercelJwt = env.VERCEL_OIDC_TOKEN ?? "";
	checks.push(
		vercelJwt !== "" &&
			(selectedIdentity === undefined || selectedIdentity === "relay")
			? await relayRead(store, () =>
					createInfisicalClient({
						binding: parseInfisicalBinding({
							siteUrl: store.endpoint,
							projectId: store.projectId,
							environment: store.environment,
							secretPath: store.secretPath,
						}),
						auth: oidcAuth({
							identityId: store.relayIdentityId,
							jwt: async () => vercelJwt,
						}),
						...(credentialFetch !== undefined
							? { fetch: credentialFetch }
							: undefined),
						...(input.sleep !== undefined ? { sleep: input.sleep } : undefined),
					}),
				)
			: {
					identity: "hobo-ci-relay",
					method: "Vercel OIDC",
					result: "not-run",
					detail:
						selectedIdentity === "reader" || selectedIdentity === "writer"
							? `not selected by --identity ${selectedIdentity}`
							: "needs the production deployment's Vercel OIDC token; after the deploy, /readyz answers ready only when the relay signed in and read its folder",
				},
	);
	const expectedIdentities = new Set(
		selectedIdentity === undefined
			? [
					...(store.deployProjectId === "" ? [] : ["hobo-ci-deploy-reader"]),
					"hobo-ci-writer",
					"hobo-ci-relay",
				]
			: [
					selectedIdentity === "reader"
						? "hobo-ci-deploy-reader"
						: selectedIdentity === "writer"
							? "hobo-ci-writer"
							: "hobo-ci-relay",
				],
	);
	const failed = checks.filter(
		(check) =>
			check.result === "fail" ||
			(expectedIdentities.has(check.identity) && check.result !== "pass"),
	);
	return {
		ok: failed.length === 0,
		status: failed.length === 0 ? "verified" : "failed",
		code:
			failed.length === 0
				? "HOBO_CI_SECRET_STORE_VERIFIED"
				: "HOBO_CI_SECRET_STORE_VERIFY_FAILED",
		message: checks
			.map(
				(check) =>
					`${check.identity} (${check.method}): ${check.result} — ${check.detail}`,
			)
			.join("\n"),
		data: data("verify", { checks }),
	};
}
