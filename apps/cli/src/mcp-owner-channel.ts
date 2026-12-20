import { randomUUID } from "node:crypto";
import {
	BITWARDEN_API_KEY_CAPTURES,
	createOwnerJobs,
	GITHUB_APP_CODE_CAPTURE,
	HAND_OFF_SIGN_IN_CAPTURES,
	INFISICAL_CLI_SESSION_CAPTURE,
	ONE_PASSWORD_SERVICE_ACCOUNT_CAPTURE,
	type OwnerChannel,
	type OwnerJobs,
} from "@hobo/ci";
import {
	createSecretCaptureApp,
	linkField,
	type ParsedSecretCaptureSpec,
	type SecretCaptureApp,
	type SecretStoreConnector,
	secretCaptureSpec,
} from "@hobo/mcp";
import { AGENT37_API_KEY_REF } from "@hobo/runners-agent37";
import type { SettingsStore } from "@hobo/ui-connect";
import { createTrustedVault, type TrustedVault } from "@hobo-labs/core";

import { z } from "zod";

import type { JsonObject, JsonValue } from "./json.js";
import { RELAY_SECRET_CAPTURE_SPECS } from "./mcp-secret-capture.js";

const Accepted = z.object({
	action: z.literal("accept"),
	content: z.object({ done: z.literal(true) }).loose(),
});

export interface McpOwnerChannel extends OwnerChannel {
	readonly jobs: OwnerJobs;
	deposit(name: string, value: string): void;
	linkFor(name: string): Readonly<{ url: string; message: string }> | undefined;
	handoffFor: NonNullable<
		Parameters<typeof createSecretCaptureApp>[0]["handoffFor"]
	>;
	cancelScope(family: "ci" | "cd", cwd: string): void;
	cancelScopeKey(scope: string): void;
	cancelAll(): void;
	close(): void;
}

export function createMcpOwnerChannel(
	options: {
		readonly storeSettings?: SettingsStore;
		readonly storeSettingsFor?: (
			family: "ci" | "cd",
			cwd: string,
		) => SettingsStore;
		readonly vaultFor?: (family: "ci" | "cd", cwd: string) => TrustedVault;
		readonly scopeKey?: (family: "ci" | "cd", cwd: string) => string;
		readonly bindScope?: (
			family: "ci" | "cd",
			cwd: string,
		) => {
			readonly key: string;
			readonly vault: TrustedVault;
			readonly storeSettings: SettingsStore;
		};
		readonly requireScope?: boolean;
		readonly prompt?: (params: JsonObject) => Promise<void>;
		readonly notify?: (method: string, params: JsonValue) => void;
		readonly form?: (
			params: JsonObject,
		) => Promise<JsonValue | undefined> | undefined;
		readonly canConfirm?: () => boolean;
		readonly ask?: (name: string) => Promise<boolean>;
	} = {},
): McpOwnerChannel {
	type Link = { url: string; message: string };
	type Handoff = NonNullable<ReturnType<McpOwnerChannel["handoffFor"]>>;
	type Lease = {
		scope: string;
		expiresAt: number;
		value?: string;
		link?: Link;
		opened?: Link;
		handoff: Handoff;
	};
	const waiting = new Map<string, Lease>();
	const epochs = new Map<string, number>();
	let closed = false;
	const cancelScope = (scope: string) => {
		epochs.set(scope, (epochs.get(scope) ?? 0) + 1);
		for (const [name, lease] of waiting) {
			if (lease.scope !== scope) continue;
			delete lease.value;
			waiting.delete(name);
		}
	};
	const sweep = () => {
		for (const lease of waiting.values())
			if (Date.now() >= lease.expiresAt) cancelScope(lease.scope);
	};
	const reserve = (scope: string, names: readonly string[]) => {
		if (closed) throw new Error("The owner session is closed.");
		sweep();
		if (
			names.some(
				(name) => waiting.has(name) && waiting.get(name)?.scope !== scope,
			)
		)
			throw new Error(
				"Another project or service is waiting for an owner handoff. Finish it before starting another.",
			);
		for (const name of names) {
			if (waiting.has(name)) continue;
			const lease: Lease = {
				scope,
				expiresAt: Date.now() + 10 * 60_000,
				handoff: {
					held: () => waiting.get(name) === lease && lease.value !== undefined,
					link: () => (waiting.get(name) === lease ? lease.link : undefined),
					cancel: () => {
						if (waiting.get(name) === lease) cancelScope(scope);
					},
					receive: async (secret) => {
						if (closed || waiting.get(name) !== lease)
							throw new Error("The owner handoff is no longer waiting.");
						lease.value = secret.reveal();
					},
				},
			};
			waiting.set(name, lease);
		}
	};
	const defaultScope = "unscoped";
	const pending = (name: string) => {
		sweep();
		if (!waiting.has(name) && !options.requireScope && !closed)
			reserve(defaultScope, [name]);
		return waiting.get(name);
	};
	const prompted = new Map<string, string>();
	const methods = (
		scope: string,
		epoch = epochs.get(scope) ?? 0,
	): Pick<
		OwnerChannel,
		| "openUrl"
		| "captureSecret"
		| "holds"
		| "reserveCaptures"
		| "requestCaptures"
	> => ({
		reserveCaptures: (names) => {
			sweep();
			if ((epochs.get(scope) ?? 0) !== epoch)
				throw new Error(
					"The owner session changed. Start this operation again.",
				);
			reserve(scope, names);
		},
		async requestCaptures(names) {
			sweep();
			if ((epochs.get(scope) ?? 0) !== epoch)
				throw new Error(
					"The owner session changed. Start this operation again.",
				);
			reserve(scope, names);
			for (const name of names) {
				const lease = waiting.get(name);
				if (!lease || lease.scope !== scope) return;
				if (lease.value === undefined) {
					const shown = await options.ask?.(name).catch(() => false);
					if (
						!shown ||
						waiting.get(name) !== lease ||
						lease.value === undefined
					)
						return;
				}
			}
		},
		async openUrl(url, message, name) {
			sweep();
			if ((epochs.get(scope) ?? 0) !== epoch)
				throw new Error(
					"The owner session changed. Start this operation again.",
				);
			reserve(scope, [name]);
			const lease = waiting.get(name);
			if (lease) lease.opened = { url, message };
		},
		async captureSecret({ name }) {
			sweep();
			if ((epochs.get(scope) ?? 0) !== epoch)
				throw new Error(
					"The owner session changed. Start this operation again.",
				);
			reserve(scope, [name]);
			const lease = waiting.get(name);
			if (!lease) return undefined;
			const link = lease.opened;
			delete lease.opened;
			if (link) lease.link = link;
			else delete lease.link;
			if (lease.value === undefined && link !== undefined)
				await options.ask?.(name).catch(() => false);
			if (waiting.get(name) !== lease) return undefined;
			const value = lease.value;
			if (value !== undefined) {
				delete lease.value;
				waiting.delete(name);
			}
			return value;
		},
		holds: (name) =>
			(epochs.get(scope) ?? 0) === epoch &&
			waiting.get(name)?.scope === scope &&
			waiting.get(name)?.value !== undefined,
	});
	const owner: McpOwnerChannel = {
		privateCaptureAllowed: true,
		...(options.storeSettings
			? { storeSettings: options.storeSettings }
			: undefined),
		...(options.storeSettingsFor
			? { storeSettingsFor: options.storeSettingsFor }
			: undefined),
		...(options.vaultFor ? { vaultFor: options.vaultFor } : undefined),
		...methods(defaultScope),
		forScope: (family, cwd) => {
			const scope = options.scopeKey?.(family, cwd) ?? `${family}\u0000${cwd}`;
			if (!epochs.has(scope)) epochs.set(scope, 0);
			return { ...owner, ...methods(scope) };
		},
		...(options.bindScope
			? {
					bindScope: (family: "ci" | "cd", cwd: string) => {
						const binding = options.bindScope?.(family, cwd);
						if (!binding) throw new Error("No owner session binding.");
						if (!epochs.has(binding.key)) epochs.set(binding.key, 0);
						return {
							...owner,
							...methods(binding.key),
							vault: binding.vault,
							storeSettings: binding.storeSettings,
						};
					},
				}
			: undefined),
		deposit(name, value) {
			const lease = pending(name);
			if (!lease) throw new Error("The owner handoff is no longer waiting.");
			lease.value = value;
		},
		linkFor: (name) => waiting.get(name)?.link,
		handoffFor: (name) => {
			const lease = pending(name);
			if (lease) lease.expiresAt = Date.now() + 10 * 60_000;
			return lease?.handoff;
		},
		cancelScope: (family, cwd) =>
			cancelScope(options.scopeKey?.(family, cwd) ?? `${family}\u0000${cwd}`),
		cancelScopeKey: cancelScope,
		cancelAll() {
			for (const scope of epochs.keys())
				epochs.set(scope, (epochs.get(scope) ?? 0) + 1);
			for (const lease of waiting.values()) delete lease.value;
			waiting.clear();
		},
		close() {
			closed = true;
			for (const lease of waiting.values()) delete lease.value;
			waiting.clear();
			epochs.clear();
			prompted.clear();
		},
		async show(url, message, jobKey) {
			if (options.prompt === undefined) return;
			const elicitationId = `hobo-${randomUUID()}`;
			prompted.set(jobKey, elicitationId);
			await options.prompt?.({ mode: "url", elicitationId, url, message });
		},
		async confirm({ url, message }) {
			const answer = options.form?.({
				mode: "form",
				message,
				requestedSchema: {
					type: "object",
					properties: {
						link: linkField(url, "Approval link"),
						done: { type: "boolean", title: "Done", default: true },
					},
				},
			});
			if (answer === undefined) return undefined;
			return Accepted.safeParse(await answer).success;
		},
		canConfirm: () => options.canConfirm?.() === true,
		askForm: async (params) => options.form?.(params),
		async choose({ title = "Organization", message, choices }) {
			if (options.canConfirm?.() !== true || choices.length === 0)
				return undefined;
			const answer = await options.form?.({
				mode: "form",
				message,
				requestedSchema: {
					type: "object",
					properties: {
						choice: {
							type: "string",
							title,
							oneOf: choices.map((item) => ({
								const: item.value,
								title: item.label,
							})),
						},
					},
					required: ["choice"],
				},
			});
			const parsed = z
				.object({
					action: z.literal("accept"),
					content: z.object({ choice: z.string() }),
				})
				.safeParse(answer);
			return parsed.success &&
				choices.some((item) => item.value === parsed.data.content.choice)
				? parsed.data.content.choice
				: undefined;
		},
		jobs: createOwnerJobs({
			onSettled: (key) => {
				const elicitationId = prompted.get(key);
				if (elicitationId === undefined) return;
				prompted.delete(key);
				options.notify?.("notifications/elicitation/complete", {
					elicitationId,
				});
			},
		}),
		vault: createTrustedVault(),
	};
	return owner;
}

export const INFISICAL_CLI_SESSION = INFISICAL_CLI_SESSION_CAPTURE;

const handoff = (
	name: string,
	label: string,
	purpose: string,
	limits: {
		readonly minBytes: number;
		readonly maxBytes: number;
		readonly pattern: string;
	},
) =>
	secretCaptureSpec({
		name,
		target: "handoff",
		label,
		purpose,
		charset: "printable-line",
		...limits,
	});

export const OWNER_HANDOFF_SPECS: readonly ParsedSecretCaptureSpec[] =
	Object.freeze([
		handoff(
			AGENT37_API_KEY_REF.slice("owner://".length),
			"Agent37 API key",
			"Create an API key in the dedicated CI workspace.",
			{ minBytes: 16, maxBytes: 512, pattern: "^[!-~]+$" },
		),
		handoff(
			INFISICAL_CLI_SESSION,
			"Infisical session",
			"Paste what Infisical copied after you signed in.",
			{ minBytes: 20, maxBytes: 16384, pattern: "^[A-Za-z0-9+/=]+$" },
		),
		handoff(
			GITHUB_APP_CODE_CAPTURE,
			"GitHub App code",
			"Paste the code HoBo's page showed after you created the App.",
			{
				minBytes: 3,
				maxBytes: 401,
				pattern: "^[A-Za-z0-9_-]{1,200}~[A-Za-z0-9_-]{1,200}$",
			},
		),
		handoff(
			BITWARDEN_API_KEY_CAPTURES[0],
			"Bitwarden client_id",
			"Account settings → Security → Keys → View API key.",
			{ minBytes: 10, maxBytes: 64, pattern: "^user\\.[0-9a-fA-F-]{36}$" },
		),
		handoff(
			BITWARDEN_API_KEY_CAPTURES[1],
			"Bitwarden client_secret",
			"Account settings → Security → Keys → View API key.",
			{ minBytes: 20, maxBytes: 256, pattern: "^[A-Za-z0-9]{20,}$" },
		),
		handoff(
			ONE_PASSWORD_SERVICE_ACCOUNT_CAPTURE,
			"existing 1Password token",
			"Use an existing vault-scoped credential for this session.",
			{ minBytes: 1, maxBytes: 16384, pattern: "" },
		),
		handoff(
			HAND_OFF_SIGN_IN_CAPTURES[0],
			"Infisical access token",
			"A Token Auth access token for your Infisical identity.",
			{
				minBytes: 40,
				maxBytes: 8192,
				pattern: "^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$",
			},
		),
		handoff(
			HAND_OFF_SIGN_IN_CAPTURES[1],
			"1Password Connect token",
			"A Connect server access token with access to the vault.",
			{
				minBytes: 40,
				maxBytes: 8192,
				pattern: "^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$",
			},
		),
		handoff(
			HAND_OFF_SIGN_IN_CAPTURES[0],
			"Infisical access token",
			"A Token Auth access token for your Infisical identity.",
			{
				minBytes: 40,
				maxBytes: 8192,
				pattern: "^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$",
			},
		),
		handoff(
			HAND_OFF_SIGN_IN_CAPTURES[1],
			"1Password Connect token",
			"A Connect server access token with access to the vault.",
			{
				minBytes: 40,
				maxBytes: 8192,
				pattern: "^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$",
			},
		),
		handoff(
			"HOBO_CI_PUBLIC_URL",
			"Relay URL",
			"The relay's https address; GitHub sends webhooks there.",
			{ minBytes: 9, maxBytes: 256, pattern: "^https://[^\\s/]+/?$" },
		),
		handoff(
			"HOBO_CI_GITHUB_OWNER",
			"GitHub owner",
			"The GitHub user or organization that owns the App.",
			{ minBytes: 1, maxBytes: 39, pattern: "^[A-Za-z0-9-]{1,39}$" },
		),
	]);

export function createOwnerCaptureApp(options: {
	readonly owner: McpOwnerChannel;
	readonly connector: SecretStoreConnector;
	readonly remote: boolean;
	readonly elicit: (params: JsonObject) => Promise<JsonValue | undefined>;
	readonly notify?: (method: string, params: JsonValue) => void;
}): SecretCaptureApp {
	return createSecretCaptureApp({
		specs: [...RELAY_SECRET_CAPTURE_SPECS, ...OWNER_HANDOFF_SPECS],
		handoffFor: (name) => options.owner.handoffFor(name),
		onEnd: () => options.owner.cancelAll(),
		remote: options.remote,
		linkFor: (name) => options.owner.linkFor(name),
		elicit: options.elicit,
		connector: options.connector,
		...(options.notify !== undefined ? { notify: options.notify } : undefined),
	});
}
