import { appKeys, accountKey, controlKey } from "./managed.mts";
import {
	parseBitwardenBinding,
	parseBundledStoreCoordinates,
} from "../../../../apps/relay/dist/preflight.js";
import { createCiRelayClient } from "../../../../packages/internal/providers/ci/gh-actions/dist/client.js";
import { production } from "./observe.mts";
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import {
	canonicalOwnerProjectPath,
	loadOwnerSignInCache,
	type OpenedSecretStore,
	openSecretStore,
	ownerStore,
	scopeForOwnerProject,
} from "../../../../apps/ci/dist/index.js";
import { readRelayDeployToken } from "../../../../apps/cli/dist/ci-relay-deploy-credential.js";
import {
	type RelayPreflight,
	relayPreflight,
} from "../../../../apps/cli/dist/ci-relay-preflight.js";
import {
	loadRelayJoinedYards,
	loadRelayYard,
	resolveRelayPlacement,
} from "../../../../apps/cli/dist/ci-relay-yard.js";
import {
	type OwnerInfisicalSession,
	ownerSecretStoreBindingStore,
	parseOwnerStoreBinding,
	readSecretStoreBindingText,
	SecretStoreBindingRefusal,
	type SecretStoreBindingStore,
} from "../../../../apps/cli/dist/ci-secret-store.js";
import { runCiSecretStoreConnect } from "../../../../apps/cli/dist/ci-secret-store-connect.js";
import {
	isJsonObject,
	type JsonObject,
} from "../../../../apps/cli/dist/json.js";
import { WRITER_SECRET_NAME } from "../../../../apps/cli/dist/mcp-secret-capture.js";
import { composeHoboMcp } from "../../../../apps/cli/dist/mcp-serve.js";
import type { ClientRequest } from "../../../../apps/cli/dist/mcp-store-choice.js";
import { preflightRelay } from "../../../../apps/cli/dist/owner-device-delivery.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	readOwnerSession,
} from "../../../../apps/cli/dist/owner-device-failure.js";
import { runPairedOperations } from "../../../../apps/cli/dist/owner-device-operations.js";
import { hasDeviceStore } from "../../../../apps/cli/dist/owner-device-store.js";
import type {
	OwnerSignIn,
	OwnerStoreEntries,
} from "../../../../apps/cli/dist/owner-store-session.js";
import { checkoutHeadOf } from "../../../../apps/cli/dist/vercel-prebuilt.js";
import {
	acceptRelaySetupValue,
	relayOwnerAccount,
	RELAY_SETUP_ENTRIES,
} from "../../../../apps/relay/dist/preflight.js";

export interface RelayRecovery {
	cwd: string;
	revision: string;
	signal: AbortSignal;
	request?: ClientRequest;
	beforeMutation?: () => void;
	confirmInstallation: () => Promise<boolean>;
	verifiedField?: (key: string) => string | undefined;
	mode?: "probe" | "repair" | "deploy";
}

export interface RelayResult {
	status: "blocked" | "ready" | "repaired" | "deployed" | "uncertain";
	code: string;
	session: boolean;
	missing: string[];
	invalid: string[];
}

type Server = ReturnType<typeof composeHoboMcp>;
type Check = () => Promise<void>;
const relayCodes = new Set([
	"HOBO_CI_SECRET_STORE_NOT_CONNECTED",
	"HOBO_CI_SECRET_STORE_BINDING_INVALID",
	"HOBO_CI_SECRET_STORE_SESSION_REQUIRED",
	"HOBO_CI_SECRET_STORE_LAYOUT_MISSING",
	"HOBO_CI_SECRET_STORE_BINDING_EXISTS",
	"HOBO_CI_SECRET_STORE_OIDC_SUBJECT_UNRESOLVED",
	"HOBO_CI_SECRET_STORE_API",
	"HOBO_CI_DEPLOY_AUTH_REQUIRED",
	"HOBO_CI_RELAY_PLACEMENT_INVALID",
	"HOBO_CI_RELAY_PROJECTION_REQUIRED",
	"HOBO_CI_RELAY_CONFIG_INCOMPLETE",
	"HOBO_CI_RELAY_CONFIG_UNVERIFIED",
	"HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED",
]);

function safeCode(code = "") {
	return relayCodes.has(code) ? code : "HOBO_CI_RELAY_CONFIG_UNVERIFIED";
}

type OwnerScope = Pick<RelayRecovery, "cwd" | "revision" | "signal">;
function checkoutCheck({ cwd, revision, signal }: OwnerScope): Check {
	return async () => {
		checkOwnerSignal(signal);
		const git = async (...args: string[]) =>
			(
				await promisify(execFile)("git", args, { cwd, signal, timeout: 30_000 })
			).stdout.trim();
		if (
			(await realpath(cwd)) !== cwd ||
			(await git("rev-parse", "--show-prefix")) !== "apps/relay/" ||
			(await checkoutHeadOf(cwd)) !== revision ||
			(await git(
				"status",
				"--porcelain",
				"--untracked-files=normal",
				"--ignore-submodules=none",
			))
		)
			throw new OwnerDeviceFailure("HOBO_OWNER_CHECKOUT_CHANGED");
	};
}

function withSignal(signal: AbortSignal): typeof fetch {
	return (input, init) =>
		fetch(input, {
			...init,
			signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
		});
}

function reuseStore(
	cwd: string,
	paired: boolean,
	output: Writable,
	signal: AbortSignal,
) {
	let opened: OpenedSecretStore | undefined;
	let unsupported = false;
	let site: string | undefined;
	let server: Server;
	let reuse: (() => Promise<OwnerInfisicalSession>) | undefined;
	const ownerSignIn: OwnerSignIn = async (input) => {
		const channel = server.owner.bindScope?.("ci", cwd);
		const settings = channel?.storeSettings;
		if (
			input.family !== "ci" ||
			input.cwd !== canonicalOwnerProjectPath(cwd) ||
			!settings
		)
			throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
		const selected = await settings.read();
		settings.assertCurrent?.();
		const bitwarden = selected.HOBO_SECRET_STORE === "bitwarden";
		const infisical = selected.HOBO_SECRET_STORE === "infisical";
		unsupported = !!selected.HOBO_SECRET_STORE && !infisical && !bitwarden;
		const saved = bitwarden
			? selected.BITWARDEN_STORAGE === "vault"
				? ["BW_CLIENTID", "BW_CLIENTSECRET", "BITWARDEN_ORG_KEY"].every(
						(name) => input.vault.has(name),
					)
				: input.vault.has("BWS_ACCESS_TOKEN")
			: infisical &&
				input.vault.has("INFISICAL_TOKEN") &&
				selected.INFISICAL_SIGN_IN !== "oauth";
		if (!saved)
			return {
				kind: "refused",
				code: "HOBO_OWNER_REUSE_UNAVAILABLE",
				message: "No reusable relay connection.",
				remediation: [],
			};
		const owner = await ownerStore("ci", input.vault, {
			cwd,
			env: {},
			ownerChannel: channel,
			openStore: async (id, coordinates, vault) => {
				if (bitwarden && id === "bitwarden") {
					const send = withSignal(signal);
					return openSecretStore(id, coordinates, vault, {
						noBrowser: true,
						fetch: async (input, init) => {
							const response = await send(input, {
								...init,
								redirect: "error",
							});
							if (
								response.status === 403 ||
								(response.status === 401 && init?.method === "POST")
							) {
								await response.body?.cancel();
								throw new OwnerDeviceFailure("HOBO_OWNER_PROVIDER_REJECTED");
							}
							return response;
						},
					});
				}
				if (
					id !== "infisical" ||
					!infisical ||
					coordinates.INFISICAL_SIGN_IN === "oauth"
				)
					throw new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE");
				site = coordinates.INFISICAL_SITE_URL ?? "https://app.infisical.com";
				return openSecretStore(id, coordinates, vault, {
					fetch: withSignal(signal),
				});
			},
		});
		opened = owner.opened;
		reuse = async () => {
			settings.assertCurrent?.();
			if (
				!server.sessions.status(cwd, "ci").established ||
				site !== "https://app.infisical.com"
			)
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
			const session = input.vault.reveal("INFISICAL_TOKEN");
			return session
				? { ok: true, session }
				: {
						ok: false,
						code: "HOBO_CI_SECRET_STORE_NOT_CONNECTED",
						message: "The saved connection is unavailable.",
					};
		};
		return { kind: "owner", owner };
	};
	server = composeHoboMcp({
		projectDir: cwd,
		output,
		remote: true,
		ephemeralOwner: paired,
		ownerSignIn,
		ownerAccess: "separate",
	});
	async function resume() {
		try {
			const restored = paired
				? await server.resumePairedStore()
				: (await server.sessions.establish(cwd, "ci")).status === "established";
			if (
				!restored ||
				!opened ||
				!server.sessions.status(cwd, "ci").established
			)
				return unsupported
					? "HOBO_CI_RELAY_PROVIDER_UNSUPPORTED"
					: "HOBO_OWNER_PROVIDER_REJECTED";
		} catch (error) {
			if (unsupported) return "HOBO_CI_RELAY_PROVIDER_UNSUPPORTED";
			throw error;
		}
		return;
	}
	const entries: OwnerStoreEntries = {
		...server.sessions.entries(cwd, "ci"),
		async read(name) {
			if (!opened || !server.sessions.status(cwd, "ci").established)
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
			const value = await opened.port.access(name).catch((error) => {
				checkOwnerSignal(signal);
				if (error instanceof OwnerDeviceFailure) throw error;
				if (!server.sessions.status(cwd, "ci").established)
					throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
				throw new OwnerDeviceFailure("HOBO_OWNER_PROVIDER_UNAVAILABLE");
			});
			if (!server.sessions.status(cwd, "ci").established)
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
			if (value.status === "ok" && typeof value.material === "string")
				return value.material;
			if (value.status === "denied" && value.code === "secret-not-found")
				return;
			throw new OwnerDeviceFailure(
				value.status === "denied" &&
					["infisical-unauthorized", "infisical-forbidden"].includes(
						value.code ?? "",
					)
					? "HOBO_OWNER_PROVIDER_REJECTED"
					: "HOBO_OWNER_PROVIDER_UNAVAILABLE",
			);
		},
	};
	return {
		server,
		resume,
		entries,
		opened: () => opened,
		connectable: () =>
			site === "https://app.infisical.com" ? reuse : undefined,
	};
}

async function connect(
	{ cwd, signal }: RelayRecovery,
	server: Server,
	store: SecretStoreBindingStore,
	check: Check,
	ownerInfisicalSession: () => Promise<OwnerInfisicalSession>,
	writeStarted: () => void,
) {
	await check();
	checkOwnerSignal(signal);
	if ((await store.read()) !== undefined)
		return "HOBO_CI_SECRET_STORE_BINDING_EXISTS";
	const result = await runCiSecretStoreConnect({
		subcommand: "connect",
		cwd,
		env: {},
		values: {},
		interactive: false,
		prompt: async () => {
			throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
		},
		fetch: async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const method =
				init?.method ?? (input instanceof Request ? input.method : "GET");
			if (
				url.origin === "https://app.infisical.com" &&
				!["GET", "HEAD"].includes(method.toUpperCase())
			) {
				await check();
				checkOwnerSignal(signal);
				writeStarted();
			}
			return withSignal(signal)(input, init);
		},
		credentials: server.sessions.credentials(cwd, "ci"),
		bindingStore: {
			...store,
			write: async (text) => {
				await check();
				if ((await store.read()) !== undefined)
					throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
				checkOwnerSignal(signal);
				writeStarted();
				await store.write(text);
			},
		},
		ownerInfisicalSession,
	});
	if (result.code === "HOBO_CI_SECRET_STORE_SIGN_IN")
		return "HOBO_CI_SECRET_STORE_NOT_CONNECTED";
	return result.ok && result.code === "HOBO_CI_SECRET_STORE_CONNECTED"
		? undefined
		: safeCode(result.code);
}

function knownNames(names: unknown) {
	return RELAY_SETUP_ENTRIES.filter(
		({ name }) => Array.isArray(names) && names.includes(name),
	).map(({ name }) => name);
}

function rejection(
	result: NonNullable<Awaited<ReturnType<typeof relayPreflight>>>,
): RelayResult {
	const data = isJsonObject(result.data) ? result.data : {};
	const code = safeCode(result.code);
	return {
		status:
			code === "HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED"
				? "uncertain"
				: "blocked",
		code,
		session: true,
		missing: knownNames(data.missing),
		invalid: knownNames(data.invalid),
	};
}

async function completeRelayForm(
	params: JsonObject,
	origin: string,
	read: OwnerStoreEntries["read"],
	request: ClientRequest | undefined,
	check: Check,
) {
	const schema = params.requestedSchema;
	if (!isJsonObject(schema) || !isJsonObject(schema.properties))
		throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
	const properties = schema.properties;
	const names = Object.keys(properties).filter(
		(name) => name !== "writerClientId" && name !== "writerClientSecret",
	);
	if (
		!names.length ||
		knownNames(names).length !== names.length ||
		!properties.writerClientId ||
		!properties.writerClientSecret
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
	const content: Record<string, string> = {};
	const clientId = await read("INFISICAL_WRITER_CLIENT_ID");
	const clientSecret = clientId ? await read(WRITER_SECRET_NAME) : undefined;
	if (
		!clientId?.trim() ||
		clientId.length > 256 ||
		!clientSecret ||
		clientSecret.length < 16 ||
		clientSecret.length > 512
	)
		return "HOBO_CI_RELAY_WRITER_UNAVAILABLE";
	for (const name of names) {
		const value = name === "HOBO_CI_PUBLIC_URL" ? origin : await read(name);
		const valid = value && acceptRelaySetupValue(name, value);
		if (valid) content[name] = valid;
	}
	const needed = names.filter((name) => !Object.hasOwn(content, name));
	if (needed.length) {
		if (needed.some((key) => appKeys.includes(key)))
			return "HOBO_CI_GITHUB_APP_SETUP_REQUIRED";
		if (needed.includes(accountKey) || needed.includes(controlKey))
			return "HOBO_CI_ACCOUNT_BINDING_REQUIRED";
		if (!request) return "HOBO_CI_RELAY_PRIVATE_FORM_REQUIRED";
		const fields = Object.fromEntries(
			Object.entries(properties).filter(([name]) => needed.includes(name)),
		);
		const response = await request("elicitation/create", {
			mode: "form",
			message:
				"Complete the missing relay settings. The values go directly to your selected store.",
			requestedSchema: {
				type: "object",
				properties: fields,
				required: needed,
				additionalProperties: false,
			},
		});
		if (
			!isJsonObject(response) ||
			response.action !== "accept" ||
			!isJsonObject(response.content)
		)
			return "HOBO_OWNER_CONSENT_DECLINED";
		const answers = response.content;
		if (Object.keys(answers).length !== needed.length)
			return "HOBO_CI_RELAY_CONFIG_INCOMPLETE";
		for (const name of needed) {
			const value = answers[name];
			const valid =
				typeof value === "string" && acceptRelaySetupValue(name, value);
			if (!valid) return "HOBO_CI_RELAY_CONFIG_INCOMPLETE";
			content[name] = valid;
		}
	}
	await check();
	return {
		action: "accept",
		content: {
			...content,
			writerClientId: clientId,
			writerClientSecret: clientSecret,
		},
	};
}

async function inspect(
	cwd: string,
	store: SecretStoreBindingStore,
): Promise<RelayPreflight> {
	const yard = await loadRelayYard(cwd);
	if (!yard) throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
	const text = await readSecretStoreBindingText(store);
	let bitwarden = false;
	if (text !== undefined) {
		try {
			bitwarden = !!parseBitwardenBinding(text);
		} catch {
			throw new SecretStoreBindingRefusal(
				"HOBO_CI_SECRET_STORE_BINDING_INVALID",
				"Invalid owner binding.",
			);
		}
		if (!bitwarden) parseOwnerStoreBinding(text);
	}
	const placement = resolveRelayPlacement(
		yard,
		"production",
		await loadRelayJoinedYards(
			cwd,
			yard,
			bitwarden ? "bitwardenRelayJunction" : undefined,
		),
	);
	return { placement, store, text };
}

export async function recoverRelay(
	options: RelayRecovery,
): Promise<RelayResult> {
	const { cwd, revision, signal, mode = "probe", request } = options;
	const output = new Writable({
		write(_chunk, _encoding, done) {
			done();
		},
	});
	let session = false;
	let server: Server | undefined;
	let dispatched = false;
	let writing = false;
	let repaired = false;
	const result = (
		code: string,
		status: RelayResult["status"] = "blocked",
	): RelayResult => ({ status, code, session, missing: [], invalid: [] });
	try {
		checkOwnerSignal(signal);
		if (!/^[a-f0-9]{40}$/.test(revision))
			return result("HOBO_OWNER_REVISION_INVALID");
		if (!["probe", "repair", "deploy"].includes(mode))
			return result("HOBO_OWNER_POLICY_INVALID");
		const paired = await previousStore(cwd, signal);
		if (paired === undefined) return result("HOBO_OWNER_REUSE_UNAVAILABLE");
		const check = checkoutCheck(options);
		await check();
		const saved = reuseStore(cwd, paired, output, signal);
		server = saved.server;
		const failure = await saved.resume();
		if (failure) return result(failure);
		const store = ownerSecretStoreBindingStore(saved.entries);
		const settings = server.owner.bindScope?.("ci", cwd)?.storeSettings;
		if (!settings) return result("HOBO_OWNER_SCOPE_REFUSED");
		await preflightRelay(cwd, revision);
		checkOwnerSignal(signal);
		let preflight = await inspect(cwd, store);
		session = true;
		const verifyCurrent = async () => {
			await check();
			settings.assertCurrent?.();
			if (
				!server?.sessions.status(cwd, "ci").established ||
				(await store.read()) !== preflight.text
			)
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
			checkOwnerSignal(signal);
		};
		let refused = await relayPreflight(preflight);
		const ownerSession = saved.connectable();
		if (
			mode === "repair" &&
			refused?.code === "HOBO_CI_SECRET_STORE_NOT_CONNECTED" &&
			preflight.text === undefined &&
			ownerSession
		) {
			await verifyCurrent();
			const code = await connect(
				options,
				server,
				store,
				verifyCurrent,
				ownerSession,
				() => {
					options.beforeMutation?.();
					writing = true;
				},
			);
			if (code)
				return writing
					? result("HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED", "uncertain")
					: result(code);
			repaired = true;
			preflight = await inspect(cwd, store);
			if (!preflight.text)
				return result("HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED", "uncertain");
			writing = false;
			refused = await relayPreflight(preflight);
		}
		if (
			mode === "repair" &&
			refused?.code === "HOBO_CI_RELAY_CONFIG_INCOMPLETE" &&
			preflight.placement.productionOrigin
		) {
			const origin = preflight.placement.productionOrigin;
			const initial = rejection(refused);
			if (!(await options.confirmInstallation()))
				return result("HOBO_CI_GITHUB_APP_SETUP_REQUIRED");
			let blocked: string | undefined;
			await verifyCurrent();
			const updated = await relayPreflight({
				...preflight,
				fetch: async (input, init) => {
					const url = new URL(
						input instanceof Request ? input.url : String(input),
					);
					if (url.pathname === "/api/v1/auth/token/revoke")
						return fetch(input, init);
					checkOwnerSignal(signal);
					settings.assertCurrent?.();
					options.beforeMutation?.();
					writing = true;
					return withSignal(signal)(input, init);
				},
				owner: {
					privateCaptureAllowed: true,
					canConfirm: () => true,
					storeSettings: settings,
					askForm: async (params) => {
						const answer = await completeRelayForm(
							params,
							origin,
							async (name) => {
								const existing = await saved.entries.read(name);
								if (
									name === "HOBO_CI_GITHUB_APP_ID" ||
									name === "HOBO_CI_GITHUB_APP_CLIENT_ID"
								) {
									const checked = options.verifiedField?.(name);
									if (
										options.verifiedField &&
										(!checked ||
											(existing !== undefined && checked !== existing))
									)
										throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
									return checked ?? existing;
								}
								if (name !== accountKey || existing || origin !== production)
									return existing;
								return (await principal(saved.server, cwd, signal))?.accountId;
							},
							request,
							verifyCurrent,
						);
						if (typeof answer === "string") {
							blocked = answer;
							return { action: "cancel" };
						}
						return answer;
					},
				},
			});
			if (blocked) return { ...initial, code: blocked };
			if (updated) {
				if (writing)
					return result("HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED", "uncertain");
				return rejection(updated);
			}
			repaired = true;
			await verifyCurrent();
			refused = await relayPreflight(preflight);
			if (refused && writing)
				return result("HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED", "uncertain");
			writing = false;
		}
		if (refused) return rejection(refused);
		await verifyCurrent();
		const credentials = server.sessions.credentials(cwd, "ci");
		const hasDelivery = async () =>
			(await readRelayDeployToken({ ownerCredentials: credentials })).ok;
		if (!(await hasDelivery())) return result("HOBO_CI_DEPLOY_AUTH_REQUIRED");
		if (mode !== "deploy")
			return repaired
				? result("HOBO_CI_RELAY_CONFIG_REPAIRED", "repaired")
				: result("HOBO_CI_RELAY_CONFIG_READY", "ready");
		if (!request) return result("HOBO_CI_RELAY_PRIVATE_FORM_REQUIRED");
		let approval = false;
		const guard: ClientRequest = async (method, params) => {
			checkOwnerSignal(signal);
			if (approval || method !== "elicitation/create" || params.paused === true)
				return { action: "decline" };
			approval = true;
			return request(method, params);
		};
		if (!(await options.confirmInstallation()))
			return result("HOBO_CI_GITHUB_APP_SETUP_REQUIRED");
		const receipts = await runPairedOperations(
			server,
			{ cwd, family: "ci" },
			guard,
			signal,
			revision,
			(status) => {
				if (status === "running") {
					options.beforeMutation?.();
					dispatched = true;
				}
			},
			async () => {
				await verifyCurrent();
				if (
					(await relayPreflight(preflight)) ||
					!(await hasDelivery()) ||
					!(await options.confirmInstallation())
				)
					throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
				await preflightRelay(cwd, revision);
			},
			"reuse-only",
		);
		if (
			receipts.length !== 2 ||
			!receipts.every(
				(receipt) => receipt.ok && receipt.code === "HOBO_CI_DEPLOYED",
			)
		)
			return result("HOBO_OWNER_DELIVERY_UNCERTAIN", "uncertain");
		return result("HOBO_CI_DEPLOYED", "deployed");
	} catch (error) {
		if (dispatched) return result("HOBO_OWNER_DELIVERY_UNCERTAIN", "uncertain");
		if (writing)
			return result("HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED", "uncertain");
		if (signal.aborted) return result("HOBO_OWNER_CANCELLED");
		if (error instanceof OwnerDeviceFailure) return result(error.code);
		if (error instanceof SecretStoreBindingRefusal)
			return result(safeCode(error.code));
		return result("HOBO_OWNER_OPERATION_FAILED");
	} finally {
		await server?.close().catch(() => {});
		output.destroy();
	}
}

async function previousStore(cwd: string, signal: AbortSignal) {
	const paired = await readOwnerSession(() => hasDeviceStore(cwd), signal);
	if (paired) return true;
	const cached = await readOwnerSession(
		() =>
			!!loadOwnerSignInCache(
				scopeForOwnerProject("ci", canonicalOwnerProjectPath(cwd)),
			),
		signal,
	);
	return cached ? false : undefined;
}

async function principal(server: Server, cwd: string, signal: AbortSignal) {
	try {
		const accountToken = async () => {
			const resolved = await server.sessions
				.credentials(cwd, "ci")
				.resolve("owner://HOBO_CI_ACCOUNT_TOKEN", "hobo-ci-account");
			return resolved?.token ?? "";
		};
		return await createCiRelayClient({
			origin: production,
			fetch: withSignal(signal),
			accountToken,
		}).getInstallations();
	} catch {
		return undefined;
	}
}
export type GithubOwnerAccess = {
	store: OpenedSecretStore;
	read: (name: string) => Promise<string | undefined>;
	principal: () => Promise<
		{ accountId: string; installationIds: readonly number[] } | undefined
	>;
	check: () => Promise<void>;
	close: () => Promise<void>;
	canCreate: boolean;
	permits: (installationId: string, accountId?: string) => Promise<boolean>;
};
export async function githubOwner(
	options: OwnerScope,
): Promise<GithubOwnerAccess | undefined> {
	const { cwd, signal } = options;
	const paired = await previousStore(cwd, signal);
	if (paired === undefined) return;
	const check = checkoutCheck(options);
	await check();
	const output = new Writable({
		write(_part, _encoding, done) {
			done();
		},
	});
	const saved = reuseStore(cwd, paired, output, signal);
	const { server, entries } = saved;
	const close = async () => {
		await server.close().catch(() => {});
		output.destroy();
	};
	try {
		if (await saved.resume()) throw new Error("OWNER_UNAVAILABLE");
		const settings = server.owner.bindScope?.("ci", cwd)?.storeSettings;
		const opened = saved.opened();
		if (!opened || !settings) throw new Error("OWNER_UNAVAILABLE");
		const binding = ownerSecretStoreBindingStore(entries);
		const text = await readSecretStoreBindingText(binding);
		const verify = async () => {
			await check();
			settings.assertCurrent?.();
			if (
				!server.sessions.status(cwd, "ci").established ||
				(await binding.read()) !== text
			)
				throw new Error("OWNER_CHANGED");
		};
		const coordinates =
			text && opened.id === "infisical"
				? parseBundledStoreCoordinates(text)
				: undefined;
		const runtimeFolder = async () =>
			coordinates && opened.readInfisicalFolder
				? opened.readInfisicalFolder(coordinates.binding)
				: undefined;
		const folder = await runtimeFolder();
		const observed = new Map<string, string | undefined>();
		const readOwner = async (key: string) => {
			const value = await entries.read(key);
			if (observed.has(key) && value !== observed.get(key))
				throw new Error("APP_CHANGED");
			observed.set(key, value);
			return value;
		};
		await verify();
		return {
			store: opened,
			check: async () => {
				await verify();
				for (const key of observed.keys()) await readOwner(key);
				const latest = await runtimeFolder();
				if (
					[...appKeys, accountKey, controlKey].some(
						(key) => latest?.[key] !== folder?.[key],
					)
				)
					throw new Error("APP_CHANGED");
			},
			close,
			principal: async () => {
				const bound = await principal(server, cwd, signal);
				if (bound) {
					const expected =
						folder?.[accountKey] ?? (await readOwner(accountKey));
					if (expected && expected !== bound.accountId)
						throw new Error("ACCOUNT_CHANGED");
				}
				return bound;
			},
			permits: async (id, bound) => {
				const account =
					folder?.[accountKey] ?? (await readOwner(accountKey)) ?? bound;
				const controls = folder?.[controlKey] ?? (await readOwner(controlKey));
				if (!account || !controls || (bound && account !== bound)) return false;
				try {
					const configured = relayOwnerAccount(controls, account);
					return (
						!!configured &&
						configured.scopes.includes("policy:read") &&
						configured.installationIds.some((value) => String(value) === id)
					);
				} catch {
					return false;
				}
			},
			canCreate: !!folder && appKeys.every((key) => !(key in folder)),
			read: async (name) => {
				if (!appKeys.includes(name)) throw new Error("OUT_OF_SCOPE");
				const owner = await readOwner(name);
				const runtime = folder?.[name];
				if ((folder && name in folder && !runtime?.trim()) || owner === "")
					throw new Error("APP_INVALID");
				if (owner && runtime && owner !== runtime)
					throw new Error("APP_CONFLICT");
				return owner ?? runtime;
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}
