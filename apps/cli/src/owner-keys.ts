import { existsSync } from "node:fs";
import path from "node:path";
import {
	hasSecretStoreLocator,
	type OpenedSecretStore,
	type OwnerStoreDeps,
	ownerStore,
	ownerStoreSessionEnvironment,
} from "@hobo/ci";
import { isLifecycleAction } from "@hobo/commands";
import { createTrustedVault, type TrustedVault } from "@hobo/core";
import { ownerStoreEnvironment } from "./owner-store-env.js";

export const PULUMI_STATE_KEY = "HOBO_PULUMI_STATE_PASSPHRASE";

export const CLAIM_ACTION_KEY = "HOBO_CLAIM_ACTION_KEY";

export const ownerKeys: TrustedVault = createTrustedVault();

export type OwnerKeysOutcome =
	| { readonly kind: "loaded"; readonly keys: readonly string[] }
	| { readonly kind: "no-store" }
	| {
			readonly kind: "refused";
			readonly code:
				| "HOBO_PULUMI_STATE_KEY_MISSING"
				| "HOBO_OWNER_KEY_MISSING"
				| "HOBO_OWNER_STORE_UNAVAILABLE";
			readonly message: string;
	  };

export interface LoadOwnerKeysInput {
	readonly env: NodeJS.ProcessEnv;

	readonly verb: string | null;
	readonly subcommand: string;

	readonly help?: boolean;

	readonly cwd: string;
	readonly vault?: TrustedVault;

	readonly open?: () => Promise<OpenedSecretStore | undefined>;
	readonly ownerStoreDeps?: Pick<OwnerStoreDeps, "openStore" | "locator">;
}

async function openOwnerStore(
	input: LoadOwnerKeysInput,
): Promise<OpenedSecretStore | undefined> {
	if (input.open !== undefined) return input.open();

	const signIn = createTrustedVault();
	try {
		const storeEnv = await ownerStoreSessionEnvironment(
			{ ...input.ownerStoreDeps, cwd: input.cwd },
			input.env,
		);
		const owner = await ownerStore("cd", signIn, {
			env: ownerStoreEnvironment(storeEnv),
			workloadOidc: input.env,
			cwd: input.cwd,
			...input.ownerStoreDeps,
		});
		return owner.opened;
	} finally {
		signIn.clear();
	}
}

export function ciUsesYard(subcommand: string): boolean {
	return isLifecycleAction(subcommand) && subcommand !== "status";
}

export function ownerKeysFor(
	input: Pick<LoadOwnerKeysInput, "env" | "verb" | "subcommand" | "help">,
): readonly string[] {
	if (input.help || input.verb === null) return [];
	const keys: string[] = [];
	if (
		input.verb === "claim" ||
		(input.verb === "ci" && input.subcommand === "secret-store")
	)
		keys.push(CLAIM_ACTION_KEY);

	const ciWithoutYard = input.verb === "ci" && !ciUsesYard(input.subcommand);
	if (
		!ciWithoutYard &&
		input.env.HOBO_PULUMI_LIVE === "1" &&
		input.env.HOBO_PULUMI_WORKDIR
	)
		keys.push(PULUMI_STATE_KEY);
	return keys;
}

export async function loadOwnerKeys(
	input: LoadOwnerKeysInput,
): Promise<OwnerKeysOutcome> {
	const vault = input.vault ?? ownerKeys;
	const keys = ownerKeysFor(input);
	if (keys.length === 0) return { kind: "loaded", keys: [] };
	const unavailable = (): OwnerKeysOutcome => {
		vault.clear();
		return {
			kind: "refused",
			code: "HOBO_OWNER_STORE_UNAVAILABLE",
			message:
				"Cannot open or read the owner's secret store; reconnect it before using retained state or claim actions.",
		};
	};
	let store: OpenedSecretStore | undefined;
	try {
		store = await openOwnerStore(input);
	} catch {
		return unavailable();
	}
	if (store === undefined) {
		if (
			hasSecretStoreLocator(input.cwd, input.env) ||
			input.env.HOBO_SECRET_STORE
		)
			return unavailable();
		return { kind: "no-store" };
	}
	const loaded: string[] = [];
	for (const name of keys) {
		const read = await store.port.access(name).catch(() => undefined);
		if (read === undefined) return unavailable();
		if (read.status === "ok" && read.material) {
			vault.put(name, read.material);
			loaded.push(name);
			continue;
		}
		if (read.status === "ok" || read.code !== "secret-not-found")
			return unavailable();
		if (
			name === PULUMI_STATE_KEY &&
			existsSync(path.join(String(input.env.HOBO_PULUMI_WORKDIR), "state"))
		) {
			vault.clear();
			return {
				kind: "refused",
				code: "HOBO_PULUMI_STATE_KEY_MISSING",
				message: `The retained Pulumi workspace has state, and the selected store holds no ${PULUMI_STATE_KEY}. Reconnect using the original key through the HoBo owner hand-off.`,
			};
		}
		vault.clear();
		return {
			kind: "refused",
			code: "HOBO_OWNER_KEY_MISSING",
			message: `The selected store needs ${name}. Use the HoBo owner hand-off; if this key already protects state or pending claims, use the original key.`,
		};
	}
	return { kind: "loaded", keys: loaded };
}
