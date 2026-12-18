import { readFile } from "node:fs/promises";
import type { FleetLog, Outcome } from "@hobo/fleet-core";
import type { SecretsPort } from "@hobo/identity-core";
import { openBaoFleetStore } from "@hobo/secrets-openbao";
import {
	type AuthorityConfig,
	readAuthorityConfig,
} from "../compose/config.js";

export function configPathOf(argv: readonly string[]): string | undefined {
	const index = argv.indexOf("--config");
	if (index >= 0) return argv[index + 1];
	const inline = argv.find((arg) => arg.startsWith("--config="));
	return inline?.slice("--config=".length);
}

export const stderrLog: FleetLog = (event, fields) => {
	process.stderr.write(
		`${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`,
	);
};

type FleetStoreFactory = (
	config: NonNullable<AuthorityConfig["record"]["secretStore"]>,
	identityToken: string,
) => SecretsPort;
const installedFleetStores: ReadonlyMap<string, FleetStoreFactory> = new Map([
	[openBaoFleetStore.kind, openBaoFleetStore.open],
]);

export async function openSecrets(
	config: AuthorityConfig,
	stores = installedFleetStores,
): Promise<Outcome<SecretsPort>> {
	const store = config.record.secretStore;
	const open = store && stores.get(store.kind);
	if (!store || !open)
		return {
			ok: false,
			error: {
				code: "invalid-request",
				message: "secretStore must name an imported storage provider",
			},
		};
	let token: string;
	try {
		token = (await readFile(store.tokenFile, "utf8")).trim();
	} catch {
		return {
			ok: false,
			error: {
				code: "invalid-request",
				message: `cannot read ${store.tokenFile}`,
			},
		};
	}
	return {
		ok: true,
		value: open(store, token),
	};
}

export async function boot(
	argv: readonly string[],
	usage: string,
): Promise<Readonly<{ config: AuthorityConfig; secrets: SecretsPort }>> {
	const path = configPathOf(argv);
	if (path === undefined) fail(usage);
	const config = await readAuthorityConfig(path);
	if (!config.ok) fail(config.error.message);
	const secrets = await openSecrets(config.value);
	if (!secrets.ok) fail(secrets.error.message);
	return { config: config.value, secrets: secrets.value };
}

export function fail(message: string): never {
	process.stderr.write(`${message}\n`);
	process.exit(2);
}

export function onShutdown(stop: () => Promise<void>): void {
	let stopping = false;
	const handler = () => {
		if (stopping) return;
		stopping = true;
		void stop().finally(() => process.exit(0));
	};
	process.once("SIGTERM", handler);
	process.once("SIGINT", handler);
}
