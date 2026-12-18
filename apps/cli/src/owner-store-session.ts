import { realpathSync } from "node:fs";
import path from "node:path";
import type { CredentialResolver } from "@hobo/cd-core";
import {
	KEPT_STORE_SIGN_INS,
	type OpenedSecretStore,
	type OwnerChannel,
	type OwnerSignInOutcome,
	type OwnerStoreDeps,
	ownerStore,
	signInOwnerStore,
	storeLabel,
	withoutSecretEnv,
} from "@hobo/ci";
import { createGithubAppTransport } from "@hobo/ci-gh-actions";
import type { BitwardenBinding } from "@hobo/relay/preflight";
import { SECRET_STORE_BINDING_ENTRY } from "@hobo/secrets-claim-adapters";
import {
	GITHUB_APP_CREDENTIAL_SCHEME,
	type GithubAppRepository,
	parseGithubAppInstallationRef,
} from "@hobo/secrets-locators/github-app";
import { createTrustedVault, type TrustedVault } from "@hobo-labs/core";
import { z } from "zod";

import {
	type AgentVaultBroker,
	type AgentVaultProxyDeps,
	type AgentVaultRouter,
	type AgentVaultStatus,
	createAgentVaultBroker,
} from "./agent-vault-broker.js";

export type OwnerStoreLabel = "Infisical" | "1Password" | "Bitwarden";

export type OwnerSessionState =
	| Readonly<{ status: "established"; store: OwnerStoreLabel }>
	| Readonly<{ status: "unchosen" }>
	| Readonly<{
			status: "sign-in-needed";
			store: OwnerStoreLabel;
			code: string;
			reason?: string;
	  }>;

export type OwnerSessionStatus = Readonly<{
	established: boolean;
	store?: OwnerStoreLabel;
	agentVault?: AgentVaultStatus;
	relaySession?: Readonly<{ expiresInSeconds: number }>;
}>;

type BitwardenRead = () => Promise<Readonly<Record<string, string>>>;
type PinPhase = "stage" | "authorize" | "revoke" | "complete";
export type PinBitwardenDeployment = (
	binding: BitwardenBinding,
	deploymentId: string,
	phase: PinPhase,
	read: BitwardenRead,
) => Promise<void>;
export interface OwnerStoreEntries {
	readonly readBitwardenRelay?: BitwardenRead;
	readonly pinBitwardenDeployment?: (
		binding: BitwardenBinding,
		deploymentId: string,
		phase: PinPhase,
	) => Promise<void>;
	readonly inspectRelay?: (
		binding: import("@hobo/secrets-infisical").ParsedInfisicalBinding,
		origin: string,
		proposed?: ReadonlyMap<string, string>,
	) => Promise<import("@hobo/relay/preflight").RelayConfigGaps>;
	read(name: string): Promise<string | undefined>;
	write(name: string, value: string): Promise<void>;
}

const LINK = /\bhttps?:\/\/\S+/gu;
const IDENTIFIER =
	/\b(?:(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{12,}|[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+){2,})\b/gu;

export function publicReason(message: string): string {
	return message
		.replace(LINK, "<link>")
		.replace(IDENTIFIER, "<id>")
		.slice(0, 300);
}

export interface OwnerStoreSessions {
	establish(cwd: string, family?: "ci" | "cd"): Promise<OwnerSessionState>;
	invalidate?(cwd: string, family?: "ci" | "cd"): void;
	status(cwd: string, family?: "ci" | "cd"): OwnerSessionStatus;
	credentials(cwd: string, family?: "ci" | "cd"): CredentialResolver;
	entries(cwd: string, family?: "ci" | "cd"): OwnerStoreEntries;
	agentVault(cwd: string, family?: "ci" | "cd"): AgentVaultRouter | undefined;
	close(): Promise<void>;
}

export class OwnerCredentialUnavailable extends Error {
	constructor(
		readonly ref: string,
		readonly reason:
			| "no-session"
			| "not-in-store"
			| "environment-ref"
			| "unsupported-ref"
			| "github-app-missing"
			| "github-app-not-installed"
			| "github-app-refused"
			| "relay-session-expired"
			| "relay-not-resolvable"
			| "relay-unreachable"
			| "relay-sign-in-failed",
	) {
		super(OwnerCredentialUnavailable.explain(ref, reason));
		this.name = "OwnerCredentialUnavailable";
	}

	private static explain(
		ref: string,
		reason: OwnerCredentialUnavailable["reason"],
	): string {
		switch (reason) {
			case "no-session":
				return `credential ${ref} needs the owner's store session: run HoBo MCP's choose_secret_store first, or sign in to an already configured HoBo CI relay with hobo login --relay <origin> (HoBo MCP: relay_login)`;
			case "not-in-store":
				return `credential ${ref} is not in the owner's store`;
			case "environment-ref":
				return `credential ${ref} names the process environment, which never holds credentials: store the entry in the owner's store, connect it with HoBo MCP's choose_secret_store, and use owner://<NAME>`;
			case "github-app-missing":
				return `credential ${ref} needs HoBo's GitHub App credentials (${GITHUB_APP_ID_ENTRY}, ${GITHUB_APP_PRIVATE_KEY_ENTRY}) in the owner's store relay folder: run hobo ci app create`;
			case "github-app-not-installed":
				return `credential ${ref} needs HoBo's GitHub App installed on that repository: install the App hobo ci app create made`;
			case "github-app-refused":
				return `credential ${ref} could not be minted: GitHub refused HoBo's GitHub App (check the App made by hobo ci app create)`;
			case "relay-session-expired":
				return `credential ${ref} needs a HoBo CI relay session: it ended with its process or expired, so sign in again with hobo login --relay <origin> or HoBo MCP's relay_login`;
			case "relay-not-resolvable":
				return `credential ${ref} is not one the HoBo CI relay resolves: it hands out only short-lived values (GitHub App installation tokens and the CI account credential); connect the owner's store with HoBo MCP's choose_secret_store for this entry`;
			case "relay-sign-in-failed":
				return `credential ${ref} needs a HoBo CI relay session, and the relay sign-in did not complete: run the command again and confirm the code at GitHub`;
			case "relay-unreachable":
				return `credential ${ref} could not be resolved: the HoBo CI relay did not answer`;
			case "unsupported-ref":
				return `credential ${ref} is not resolvable on this host (use owner://<NAME> or ${GITHUB_APP_CREDENTIAL_SCHEME}<owner>/<repo> after HoBo MCP's choose_secret_store)`;
		}
	}
}

// public-contract: the owner-store entry hobo ci app create writes with HoBo's GitHub App id.
export const GITHUB_APP_ID_ENTRY = "HOBO_CI_GITHUB_APP_ID";
// public-contract: the owner-store entry hobo ci app create writes with HoBo's GitHub App private key.
export const GITHUB_APP_PRIVATE_KEY_ENTRY = "HOBO_CI_GITHUB_APP_PRIVATE_KEY";

const RepositoryInstallation = z.object({
	id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

// public-contract: the credential locator scheme that reads an entry from the owner's store session.
export const OWNER_CREDENTIAL_SCHEME = "owner://";

const ENTRY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u;

function labelOf(id: string): OwnerStoreLabel {
	const label = storeLabel(id);
	return label === "1Password" || label === "Bitwarden" ? label : "Infisical";
}

const ENVIRONMENT_SCHEME = "env://";

function entryOf(ref: string): string {
	if (ref.startsWith(ENVIRONMENT_SCHEME))
		throw new OwnerCredentialUnavailable(ref, "environment-ref");
	const name = ref.startsWith(OWNER_CREDENTIAL_SCHEME)
		? ref.slice(OWNER_CREDENTIAL_SCHEME.length)
		: "";
	if (!ENTRY_NAME.test(name))
		throw new OwnerCredentialUnavailable(ref, "unsupported-ref");
	return name;
}

type Held = Readonly<{
	store: OpenedSecretStore;
	vault: TrustedVault;
	label: OwnerStoreLabel;
	broker: AgentVaultBroker | undefined;
}>;

export type OwnerSignIn = (input: {
	readonly cwd: string;
	readonly vault: TrustedVault;
	readonly family?: "ci" | "cd";
}) => Promise<OwnerSignInOutcome>;

export function ownerChannelSignIn(options: {
	readonly owner: OwnerChannel;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly deps?: Omit<OwnerStoreDeps, "env" | "cwd" | "ownerChannel">;
}): OwnerSignIn {
	return async ({ cwd, vault, family = "cd" }) => {
		const plainEnv = withoutSecretEnv(options.env ?? process.env);
		const deps: OwnerStoreDeps = {
			...options.deps,
			env: plainEnv,
			cwd,
			ownerChannel: options.owner,
			noBrowser: true,
		};
		return signInOwnerStore({
			family,
			vault,
			open: (resolved) =>
				ownerStore(family, vault, {
					...deps,
					env: { ...plainEnv, ...resolved },
				}),
			deps,
			plainEnv,
			workloadOidc: undefined,
			whatIf: false,
			handOff: true,
			silent: true,
			emit: () => undefined,
		});
	};
}

export type OwnerRelayFolder = (input: {
	readonly cwd: string;
	readonly vault: TrustedVault;
}) => Promise<OpenedSecretStore | undefined>;

async function readMaterial(
	port: OpenedSecretStore["port"],
	name: string,
): Promise<string | undefined> {
	const read = await port.access(name).catch(() => undefined);
	return read?.status === "ok" &&
		read.material !== undefined &&
		read.material !== ""
		? read.material
		: undefined;
}

async function mintInstallationToken(input: {
	readonly scope: string;
	readonly ref: string;
	readonly repository: GithubAppRepository;
	readonly relay: OpenedSecretStore | undefined;
	readonly fetch: typeof fetch | undefined;
}): Promise<string> {
	const appId =
		input.relay && (await readMaterial(input.relay.port, GITHUB_APP_ID_ENTRY));
	const privateKey =
		input.relay &&
		(await readMaterial(input.relay.port, GITHUB_APP_PRIVATE_KEY_ENTRY));
	if (!appId || !privateKey)
		throw new OwnerCredentialUnavailable(input.ref, "github-app-missing");
	const release = input.scope.startsWith("cd-release-asset:");
	const scoped = /^cd-release-asset:([1-9][0-9]*):([1-9][0-9]*)$/u.exec(
		input.scope,
	);
	const installationId = Number(scoped?.[1]);
	const repositoryId = Number(scoped?.[2]);
	if (
		release &&
		(!Number.isSafeInteger(installationId) ||
			!Number.isSafeInteger(repositoryId))
	)
		throw new OwnerCredentialUnavailable(input.ref, "github-app-refused");
	const send = input.fetch ?? fetch;
	const app = createGithubAppTransport({
		appId: appId.trim(),
		privateKey,
		fetch: async (url, init) => {
			if (!release || init?.method !== "POST") return send(url, init);
			if (
				String(url) !==
				`https://api.github.com/app/installations/${installationId}/access_tokens`
			)
				throw new OwnerCredentialUnavailable(input.ref, "github-app-refused");
			return send(url, {
				...init,
				body: JSON.stringify({
					repository_ids: [repositoryId],
					permissions: { contents: "read" },
				}),
			});
		},
	});
	const installation = await app
		.appRequest(
			`/repos/${input.repository.owner}/${input.repository.repo}/installation`,
		)
		.catch(() => undefined);
	if (installation === undefined || installation.status >= 500)
		throw new OwnerCredentialUnavailable(input.ref, "github-app-refused");
	if (installation.status === 404)
		throw new OwnerCredentialUnavailable(input.ref, "github-app-not-installed");
	const parsed = installation.ok
		? RepositoryInstallation.safeParse(
				await installation.json().catch(() => undefined),
			)
		: undefined;
	if (
		parsed === undefined ||
		!parsed.success ||
		(release && parsed.data.id !== installationId)
	)
		throw new OwnerCredentialUnavailable(input.ref, "github-app-refused");
	return app.installationToken(parsed.data.id).catch(() => {
		throw new OwnerCredentialUnavailable(input.ref, "github-app-refused");
	});
}

function keepForNextSignIn(
	keptVault: () => TrustedVault | undefined,
	vault: TrustedVault,
	code: string,
): void {
	try {
		const kept = keptVault();
		const rejected = /_(?:API_KEY|STORE_SIGN_IN)_REJECTED$/u.test(code);
		for (const name of KEPT_STORE_SIGN_INS) {
			const value = vault.reveal(name);
			if (rejected) kept?.drop(name);
			else if (value !== undefined) kept?.put(name, value);
		}
	} catch {}
}

export function createOwnerStoreSessions(options: {
	readonly signIn: OwnerSignIn;
	readonly pinBitwardenDeployment?: PinBitwardenDeployment;
	readonly bitwardenBinding?: Readonly<{
		cwd: string;
		binding: BitwardenBinding;
	}>;
	readonly relayFolder?: OwnerRelayFolder;
	readonly useCiStore?: (cwd: string, family: "ci" | "cd") => boolean;
	readonly fetch?: typeof fetch;
	readonly kept?: TrustedVault;
	readonly keptFor?: (cwd: string, family: "ci" | "cd") => TrustedVault;
	readonly assertCurrent?: (cwd: string, family: "ci" | "cd") => void;
	readonly agentVault?: AgentVaultProxyDeps;
}): OwnerStoreSessions {
	const held = new Map<string, Held>();
	const closing = new Set<Promise<void>>();
	const revisions = new Map<string, number>();
	let closed = false;
	const projectOf = (cwd: string) => {
		const absolute = path.resolve(cwd);
		try {
			return realpathSync(absolute);
		} catch {
			return absolute;
		}
	};
	const hostProject = options.bitwardenBinding
		? projectOf(options.bitwardenBinding.cwd)
		: undefined;
	const hostBinding = JSON.stringify(options.bitwardenBinding?.binding);
	const keyOf = (project: string, family: "ci" | "cd") =>
		`${family}\0${project}`;
	const drop = (key: string) => {
		const current = held.get(key);
		current?.vault.clear();
		held.delete(key);
		const ending = current?.broker?.close().catch(() => undefined);
		if (ending !== undefined) {
			closing.add(ending);
			void ending.finally(() => closing.delete(ending));
		}
	};
	const currentFor = (project: string, family: "ci" | "cd") => {
		const key = keyOf(project, family);
		if (!held.has(key)) return undefined;
		try {
			options.assertCurrent?.(project, family);
		} catch {
			revisions.set(key, (revisions.get(key) ?? 0) + 1);
			drop(key);
			return undefined;
		}
		return held.get(key);
	};
	const brokerFor = (store: OpenedSecretStore) =>
		store.agentVault !== undefined && options.agentVault !== undefined
			? createAgentVaultBroker({
					vault: store.agentVault,
					...options.agentVault,
				})
			: undefined;
	return {
		async establish(cwd, family = "cd") {
			const project = projectOf(cwd);
			const key = keyOf(project, family);
			const revision = revisions.get(key) ?? 0;
			const vault = createTrustedVault();
			if (closed)
				return {
					status: "sign-in-needed",
					store: "Infisical",
					code: "HOBO_OWNER_SESSION_CLOSED",
				};
			const keptVault = () =>
				options.keptFor?.(project, family) ?? options.kept;
			try {
				const kept = keptVault();
				for (const name of KEPT_STORE_SIGN_INS) {
					const value = kept?.reveal(name);
					if (value !== undefined && vault.reveal(name) === undefined)
						vault.put(name, value);
				}
			} catch {
				vault.clear();
				return {
					status: "sign-in-needed",
					store: "Infisical",
					code: "HOBO_OWNER_SESSION_CHANGED",
				};
			}
			let outcome: OwnerSignInOutcome;
			try {
				outcome = await options.signIn({
					cwd: project,
					vault,
					family,
				});
			} catch (error) {
				vault.clear();
				return {
					status: "sign-in-needed",
					store: "Infisical",
					code: "HOBO_OWNER_STORE_UNAVAILABLE",
					reason: publicReason(
						error instanceof Error
							? `${error.name}: ${error.message}`
							: "The store sign-in failed.",
					),
				};
			}
			if (closed || (revisions.get(key) ?? 0) !== revision) {
				vault.clear();
				return {
					status: "sign-in-needed",
					store: "Infisical",
					code: "HOBO_OWNER_SESSION_CHANGED",
				};
			}
			if (outcome.kind === "refused") {
				keepForNextSignIn(keptVault, vault, outcome.code);
				vault.clear();
				const current = held.get(key);
				return {
					status: "sign-in-needed",
					store: current?.label ?? "Infisical",
					code: outcome.code,
					reason: publicReason(outcome.message),
				};
			}
			const owner = outcome.owner;
			if (!owner.chosen) {
				vault.clear();
				return { status: "unchosen" };
			}
			const label = labelOf(owner.id);
			if (owner.opened === undefined) {
				vault.clear();
				return {
					status: "sign-in-needed",
					store: label,
					code: "HOBO_OWNER_SIGN_IN",
				};
			}
			try {
				const kept = keptVault();
				for (const name of KEPT_STORE_SIGN_INS) {
					const value = vault.reveal(name);
					if (value !== undefined) kept?.put(name, value);
				}
			} catch {
				vault.clear();
				return {
					status: "sign-in-needed",
					store: label,
					code: "HOBO_OWNER_SESSION_CHANGED",
				};
			}
			drop(key);
			held.set(key, {
				store: owner.opened,
				vault,
				label,
				broker: brokerFor(owner.opened),
			});
			return { status: "established", store: label };
		},
		invalidate(cwd, family) {
			const project = projectOf(cwd);
			for (const scope of family === undefined
				? (["ci", "cd"] as const)
				: [family]) {
				const key = keyOf(project, scope);
				revisions.set(key, (revisions.get(key) ?? 0) + 1);
				drop(key);
			}
		},
		status(cwd, family = "cd") {
			const current = currentFor(projectOf(cwd), family);
			if (current === undefined) return { established: false };
			const agentVault = current.broker?.status();
			return agentVault === undefined
				? { established: true, store: current.label }
				: { established: true, store: current.label, agentVault };
		},
		agentVault(cwd, family = "cd") {
			const project = projectOf(cwd);
			if (currentFor(project, family)?.broker === undefined) return undefined;
			return async (host) => {
				const current = currentFor(project, family);
				const unavailable = () =>
					({
						ok: false,
						refusal: {
							code: "HOBO_AGENT_VAULT_UNAVAILABLE",
							message:
								"The owner's store session closed before Agent Vault was reached.",
							remediation: [
								"Run HoBo MCP's choose_secret_store again, then ask again.",
							],
						},
					}) as const;
				if (current?.broker === undefined) return unavailable();
				const result = await current.broker.route(host);
				return currentFor(project, family) === current ? result : unavailable();
			};
		},
		credentials(cwd, family = "cd") {
			const project = projectOf(cwd);
			return {
				async resolve(ref, scope) {
					const repository = parseGithubAppInstallationRef(ref);
					const name = repository === undefined ? entryOf(ref) : undefined;
					const current = currentFor(project, family);
					if (current === undefined)
						throw new OwnerCredentialUnavailable(ref, "no-session");
					if (repository !== undefined) {
						const ci = options.useCiStore?.(project, family)
							? currentFor(project, "ci")
							: undefined;
						if (options.useCiStore && !ci)
							throw new OwnerCredentialUnavailable(ref, "no-session");
						const relay = ci
							? ci.store
							: await options
									.relayFolder?.({ cwd: project, vault: current.vault })
									.catch(() => undefined);
						const token = await mintInstallationToken({
							scope,
							ref,
							repository,
							relay,
							fetch: options.fetch,
						});
						if (
							currentFor(project, family) !== current ||
							(ci && currentFor(project, "ci") !== ci)
						)
							throw new OwnerCredentialUnavailable(ref, "no-session");
						return { token };
					}
					const material =
						name === undefined
							? undefined
							: await readMaterial(current.store.port, name);
					if (currentFor(project, family) !== current)
						throw new OwnerCredentialUnavailable(ref, "no-session");
					if (material === undefined)
						throw new OwnerCredentialUnavailable(ref, "not-in-store");
					return { token: material };
				},
			};
		},
		entries(cwd, family = "cd") {
			const project = projectOf(cwd);
			const opened = (name: string) => {
				const ref = `${OWNER_CREDENTIAL_SCHEME}${entryOf(`${OWNER_CREDENTIAL_SCHEME}${name}`)}`;
				const current = currentFor(project, family);
				if (current === undefined)
					throw new OwnerCredentialUnavailable(ref, "no-session");
				return { current, ref };
			};
			const pin =
				family === "ci" && project === hostProject
					? options.pinBitwardenDeployment
					: undefined;
			const readEntry = async (current: Held, name: string) => {
				if (
					!pin ||
					current.store.id !== "bitwarden" ||
					name !== SECRET_STORE_BINDING_ENTRY
				)
					return readMaterial(current.store.port, name);
				const result = await current.store.port.access(name);
				const { parseBitwardenBinding } = await import("@hobo/relay/preflight");
				const expected = parseBitwardenBinding(hostBinding);
				if (!expected) throw new OwnerCredentialUnavailable(name, "no-session");
				if (result.status === "denied") {
					if (result.code === "secret-not-found")
						return JSON.stringify(expected);
					throw new OwnerCredentialUnavailable(name, "no-session");
				}
				if (!result.material)
					throw new OwnerCredentialUnavailable(name, "no-session");
				const saved = parseBitwardenBinding(result.material);
				if (saved && JSON.stringify(saved) !== JSON.stringify(expected))
					throw new OwnerCredentialUnavailable(name, "no-session");
				return result.material;
			};
			const readBitwardenRelay = async (expected?: Held) => {
				const { current, ref } = opened(SECRET_STORE_BINDING_ENTRY);
				const assertCurrent = () => {
					if (
						family !== "ci" ||
						current.store.id !== "bitwarden" ||
						(expected && current !== expected) ||
						currentFor(project, family) !== current
					)
						throw new OwnerCredentialUnavailable(ref, "no-session");
				};
				assertCurrent();
				const { RELAY_RUNTIME_CONFIG_KEYS } = await import(
					"@hobo/relay/preflight"
				);
				const values: Record<string, string> = {};
				const readKey = async (key: string) => {
					assertCurrent();
					const result = await current.store.port.access(key);
					if (result.status === "denied" && result.code === "secret-not-found")
						return;
					if (result.status !== "ok" || result.material === undefined)
						throw new OwnerCredentialUnavailable(ref, "no-session");
					values[key] = result.material;
				};
				const width = 4;
				for (let i = 0; i < RELAY_RUNTIME_CONFIG_KEYS.length; i += width) {
					await Promise.all(
						RELAY_RUNTIME_CONFIG_KEYS.slice(i, i + width).map(readKey),
					);
				}
				assertCurrent();
				return Object.freeze(values);
			};

			return {
				...(pin
					? {
							readBitwardenRelay: () => readBitwardenRelay(),
							pinBitwardenDeployment: async (
								binding: BitwardenBinding,
								id: string,
								phase: PinPhase,
							) => {
								if (phase === "revoke") {
									return pin(binding, id, phase, async () => {
										throw new OwnerCredentialUnavailable(
											SECRET_STORE_BINDING_ENTRY,
											"no-session",
										);
									});
								}
								const { current, ref } = opened(SECRET_STORE_BINDING_ENTRY);
								const { parseBitwardenBinding } = await import(
									"@hobo/relay/preflight"
								);
								const check = async () => {
									if (
										current.store.id !== "bitwarden" ||
										currentFor(project, family) !== current
									)
										throw new OwnerCredentialUnavailable(ref, "no-session");
									const text = await readEntry(
										current,
										SECRET_STORE_BINDING_ENTRY,
									);
									if (
										!text ||
										JSON.stringify(parseBitwardenBinding(text)) !==
											JSON.stringify(binding) ||
										currentFor(project, family) !== current
									)
										throw new OwnerCredentialUnavailable(ref, "no-session");
								};
								const load = async () => {
									await check();
									const entries = await readBitwardenRelay(current);
									await check();
									return entries;
								};
								let inFlight: ReturnType<BitwardenRead> | undefined;
								const read: BitwardenRead = () =>
									(inFlight ??= load().finally(() => {
										inFlight = undefined;
									}));
								await check();
								await pin(binding, id, phase, read);
								try {
									await check();
								} catch (error) {
									if (phase !== "complete")
										await pin(binding, id, "revoke", read);
									throw error;
								}
							},
						}
					: undefined),
				async inspectRelay(binding, origin, proposed) {
					const { current, ref } = opened(GITHUB_APP_ID_ENTRY);
					const read = current.store.readInfisicalFolder;
					if (family !== "ci" || !read)
						throw new OwnerCredentialUnavailable(ref, "no-session");
					const { relayConfigurationGaps } = await import(
						"@hobo/relay/preflight"
					);
					if (currentFor(project, family) !== current)
						throw new OwnerCredentialUnavailable(ref, "no-session");
					const entries = await read(binding);
					if (currentFor(project, family) !== current)
						throw new OwnerCredentialUnavailable(ref, "no-session");
					return relayConfigurationGaps(
						proposed
							? { ...entries, ...Object.fromEntries(proposed) }
							: entries,
						origin,
					);
				},
				async read(name) {
					const { current, ref } = opened(name);
					const value = await readEntry(current, name);
					if (currentFor(project, family) !== current)
						throw new OwnerCredentialUnavailable(ref, "no-session");
					return value;
				},
				async write(name, value) {
					const { current, ref } = opened(name);
					await current.store.port.put(name, value);
					if (currentFor(project, family) !== current)
						throw new OwnerCredentialUnavailable(ref, "no-session");
				},
			};
		},
		async close() {
			closed = true;
			for (const key of held.keys()) drop(key);
			await Promise.all(closing);
		},
	};
}

export type RelayCredentialSource = Readonly<{
	held():
		| { readonly expiresAt: number; readonly credentials: CredentialResolver }
		| undefined;
	now(): number;
}>;

export function withRelaySession(
	sessions: OwnerStoreSessions,
	relay: RelayCredentialSource,
): OwnerStoreSessions {
	return {
		...sessions,
		status(cwd, family) {
			const store = sessions.status(cwd, family);
			const held = relay.held();
			return held === undefined
				? store
				: {
						...store,
						relaySession: {
							expiresInSeconds: Math.max(
								0,
								Math.floor((held.expiresAt - relay.now()) / 1000),
							),
						},
					};
		},
		credentials(cwd, family) {
			const store = sessions.credentials(cwd, family);
			return {
				async resolve(ref, scope) {
					const held = relay.held();
					return held === undefined || sessions.status(cwd, family).established
						? store.resolve(ref, scope)
						: held.credentials.resolve(ref, scope);
				},
			};
		},
	};
}
