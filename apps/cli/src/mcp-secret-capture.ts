import { existsSync } from "node:fs";
import path from "node:path";
import {
	type ParsedSecretCaptureSpec,
	type SecretStoreConnector,
	SecretStoreConnectorError,
	type SecretStoreStatus,
	secretCaptureSpec,
} from "@hobo/mcp";
import type { ParsedSecretStoreBinding } from "@hobo/secrets-claim-adapters";
import {
	createInfisicalClient,
	type InfisicalClient,
	InfisicalError,
	parseInfisicalBinding,
} from "@hobo/secrets-infisical";

import {
	loadSecretStoreBinding,
	SECRET_STORE_SESSION_REQUIRED,
	SecretStoreBindingRefusal,
	type SecretStoreBindingStore,
} from "./ci-secret-store.js";

export const WRITER_SECRET_NAME = "INFISICAL_WRITER_CLIENT_SECRET";

export const WRITER_IDENTITY_NAME = "hobo-secret-writer";

export const WRITER_SESSION_MAX_MS = 15 * 60_000;

const DEPLOY_SECRET_PATH = "/";

const NEXT_STEP_CONNECT =
	"Start HoBo's private owner setup for the owner's existing store, then use the HoBo owner hand-off to open the selected store and authorize this session. This relay capture adapter also needs a supported connection before capture can continue.";

export const RELAY_SECRET_CAPTURE_SPECS: readonly ParsedSecretCaptureSpec[] =
	Object.freeze([
		secretCaptureSpec({
			name: WRITER_SECRET_NAME,
			target: "writer",
			label: "One-use client secret of hobo-secret-writer",
			purpose:
				"Lets this session write a captured secret once; it is spent on use and never stored.",
			minBytes: 16,
			maxBytes: 512,
			charset: "printable-line",
		}),
		secretCaptureSpec({
			name: "VALKEY_URL",
			target: "runtime",
			label: "Valkey connection URL (optional cache member)",
			purpose:
				"Only for an owner who adds a Valkey (e.g. Aiven) cache member; it carries that service's password and it offers no workload identity.",
			minBytes: 10,
			maxBytes: 2048,
			charset: "printable-line",
			pattern: "^rediss?://[!-~]+$",
		}),
		secretCaptureSpec({
			name: "TURSO_AUTH_TOKEN",
			target: "runtime",
			label: "Turso auth token (optional cache member)",
			purpose:
				"Only for a Turso database the Vercel Marketplace integration does not already manage.",
			minBytes: 1,
			maxBytes: 4096,
			charset: "printable-line",
		}),
	]);

export function secretCaptureProjectDir(
	cwd: string,
	env: Readonly<Record<string, string | undefined>>,
): string {
	const named = env.HOBO_SECRET_STORE_PROJECT;
	if (named !== undefined && named !== "") return path.resolve(cwd, named);
	const relay = path.join(cwd, "apps", "relay");
	return existsSync(path.join(relay, "deploy", "yard.ts")) ? relay : cwd;
}

type Session = {
	readonly clientId: string;
	readonly runtime: InfisicalClient;
	readonly deploy: InfisicalClient;
	readonly expiresAtMs: number;
};

export const OWNER_STORE_FOLDER_REF = "owner-store://hobo-ci-relay";
const OWNER_STORE_DEPLOY_REF = "owner-store://hobo-ci-deploy";

export function createInfisicalCaptureConnector(options: {
	readonly bindingStore: SecretStoreBindingStore | undefined;
	readonly fetch?: typeof fetch;
	readonly now?: () => number;
}): SecretStoreConnector {
	const now = options.now ?? Date.now;
	let session: Session | undefined;

	async function binding(): Promise<
		{ binding: ParsedSecretStoreBinding } | { reason: string }
	> {
		try {
			const found = await loadSecretStoreBinding(options.bindingStore);
			if (found === undefined)
				return {
					reason: "The relay capture adapter has no configured store binding.",
				};
			if (
				found.deployCredentialIdentityId === "" ||
				found.deployCredentialIdentityId === found.deployIdentityId
			)
				return {
					reason:
						"The relay capture adapter needs a deploy credential identity distinct from the writer before it can authorize a capture session.",
				};
			return { binding: found };
		} catch (error) {
			if (
				error instanceof SecretStoreBindingRefusal &&
				error.code === SECRET_STORE_SESSION_REQUIRED
			)
				return {
					reason:
						"The owner's secret store session is not established: connect it with choose_secret_store.",
				};
			if (
				error instanceof SecretStoreBindingRefusal &&
				error.code === "HOBO_CI_SECRET_STORE_RUNTIME_UNBUILT"
			)
				return { reason: "The relay capture adapter cannot use this store." };
			if (
				error instanceof SecretStoreBindingRefusal &&
				error.code === "HOBO_CI_SECRET_STORE_BINDING_INVALID"
			)
				return {
					reason:
						"The relay capture adapter's store binding predates the deploy credential project and reader: re-run hobo ci secret-store connect through the owner hand-off to record them, then re-capture VERCEL_TOKEN into the deploy project (CONFIG-SERVICE.md).",
				};
			return {
				reason: "The relay capture adapter's store binding is unavailable.",
			};
		}
	}

	async function end(): Promise<"ended" | "none"> {
		const held = session;
		session = undefined;
		if (held === undefined) return "none";
		try {
			await held.runtime.revoke();
		} catch (error) {
			throw new SecretStoreConnectorError(
				error instanceof InfisicalError ? error.code : "unavailable",
			);
		}
		return "ended";
	}

	function live(): Session | undefined {
		if (session !== undefined && now() >= session.expiresAtMs) {
			end().catch(() => undefined);
		}
		return session;
	}

	return {
		async status(): Promise<SecretStoreStatus> {
			const found = await binding();
			if ("reason" in found)
				return {
					connected: false,
					reason: found.reason,
					nextStep: NEXT_STEP_CONNECT,
				};
			return {
				connected: true,
				storeRef: OWNER_STORE_FOLDER_REF,
				writable: live() !== undefined,
				writerSpec: WRITER_SECRET_NAME,
			};
		},
		async authorizeWriter({ clientId, secret }) {
			const found = await binding();
			if ("reason" in found)
				throw new SecretStoreConnectorError("not-connected");
			await end().catch(() => undefined);
			const store = found.binding;
			try {
				const runtime = createInfisicalClient({
					binding: parseInfisicalBinding({
						siteUrl: store.endpoint,
						projectId: store.projectId,
						environment: store.environment,
						secretPath: store.secretPath,
					}),
					auth: {
						method: "universal-auth",
						clientId,
						clientSecret: secret.reveal(),
					},

					retry: { attempts: 1 },
					...(options.fetch !== undefined
						? { fetch: options.fetch }
						: undefined),
				});
				const { expiresAtMs } = await runtime.signIn();
				const deploy = runtime.forBinding(
					parseInfisicalBinding({
						siteUrl: store.endpoint,
						projectId: store.deployProjectId,
						environment: store.environment,
						secretPath: DEPLOY_SECRET_PATH,
					}),
				);
				const until = Math.min(expiresAtMs, now() + WRITER_SESSION_MAX_MS);
				session = { clientId, runtime, deploy, expiresAtMs: until };
				return {
					ref: `hobo-writer-session://${clientId}`,
					expiresAt: new Date(until).toISOString(),
				};
			} catch (error) {
				throw new SecretStoreConnectorError(
					error instanceof InfisicalError ? error.code : "unavailable",
				);
			}
		},
		async store(target, secret) {
			const held = live();
			if (held === undefined)
				throw new SecretStoreConnectorError("writer-session-ended");
			const client = target === "deploy" ? held.deploy : held.runtime;
			try {
				await client.putSecret(secret.name, secret.reveal());
				return {
					ref: `${target === "deploy" ? OWNER_STORE_DEPLOY_REF : OWNER_STORE_FOLDER_REF}/${secret.name}`,
				};
			} catch (error) {
				throw new SecretStoreConnectorError(
					error instanceof InfisicalError ? error.code : "unavailable",
				);
			}
		},
		endWriterSession: end,
	};
}
