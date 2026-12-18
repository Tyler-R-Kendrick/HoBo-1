import { createRespExecutor } from "@hobo/data-kv/resp";
import { existingConnection } from "@hobo/iac-alchemy/existing-connection";
import {
	createInfisicalClient,
	type InfisicalClientOptions,
} from "@hobo/secrets-infisical";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export class RelayConnections extends Context.Service<
	RelayConnections,
	{
		readonly config: InfisicalClientOptions;
		readonly hostedCache: () => Promise<string>;
		readonly privateCache: () => Promise<string>;
	}
>()("Hobo/CI/RelayConnections") {}

async function ping(resolveUrl: () => Promise<string>) {
	const client = createRespExecutor({ url: await resolveUrl() });
	try {
		const reply = await client.execute(["PING"]);
		if (reply.kind !== "value" || reply.value !== "PONG")
			throw new Error("Cache refused the health check");
	} finally {
		await client.close();
	}
}
const config = existingConnection(
	"Hobo.RelayConfigService",
	Effect.flatMap(RelayConnections, ({ config }) =>
		Effect.tryPromise(async () => {
			const client = createInfisicalClient(config);
			await client.signIn();
			try {
				await client.listSecretNames();
			} finally {
				await client.revoke();
			}
		}),
	),
);
const hosted = existingConnection(
	"Hobo.RelayHostedCache",
	Effect.flatMap(RelayConnections, ({ hostedCache }) =>
		Effect.tryPromise(() => ping(hostedCache)),
	),
);
const local = existingConnection(
	"Hobo.RelayPrivateCache",
	Effect.flatMap(RelayConnections, ({ privateCache }) =>
		Effect.tryPromise(() => ping(privateCache)),
	),
);
export const configService = {
	mappings: { secretRef: config.mapping },
	providers: config.providers,
};
export const hostedCache = {
	mappings: { kv: hosted.mapping },
	providers: hosted.providers,
};
export const privateCache = {
	mappings: { kv: local.mapping },
	providers: local.providers,
};

export class BitwardenRelayConnection extends Context.Service<
	BitwardenRelayConnection,
	{ readonly check: () => Promise<void> }
>()("Hobo/CI/BitwardenRelayConnection") {}
const bitwarden = existingConnection(
	"Hobo.BitwardenRelayConfig",
	Effect.flatMap(BitwardenRelayConnection, ({ check }) =>
		Effect.tryPromise(check),
	),
);
export const bitwardenService = {
	mappings: { secretRef: bitwarden.mapping },
	providers: bitwarden.providers,
};
