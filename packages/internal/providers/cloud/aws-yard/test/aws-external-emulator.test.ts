import { once } from "node:events";
import { awsPlugin } from "@emulators/aws";
import { createServer, serve } from "@emulators/core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { existingExternalConnection } from "@hobo/iac-alchemy/existing-connection";
import { createAlchemyTestHarness } from "@hobo/iac-alchemy/test-harness";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";

it("checks an existing external bucket through the Vercel Labs AWS emulator", async () => {
	const { app } = createServer(awsPlugin);
	const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
	try {
		await once(server, "listening");
		const address = server.address();
		/* oxlint-disable anti-slop/no-runtime-typeof */
		if (address === null || typeof address === "string")
			throw new Error("emulator endpoint missing");
		/* oxlint-enable anti-slop/no-runtime-typeof */
		const origin = `http://127.0.0.1:${address.port}`;
		const existingUrl = `${origin}/existing-bucket`;
		expect((await fetch(existingUrl, { method: "PUT" })).status).toBe(200);
		async function deploy(bucketUrl: string) {
			const external = existingExternalConnection("Example.ExistingBucket", {
				timeoutMs: 3000,
				verify: (claim) =>
					claim.bindleName === "shop" &&
					claim.resourceName === "bucket" &&
					claim.configuration.endpoints?.s3 === bucketUrl,
				check: Effect.tryPromise(async () => {
					const response = await fetch(bucketUrl, { method: "HEAD" });
					if (!response.ok) throw new Error("bucket unavailable");
				}),
			});
			const definition = bindle("shop", (b) => ({
				bucket: b.external({ endpoints: { s3: bucketUrl } }),
			}));
			const program = mapBindleToAlchemy(
				definition,
				{ external: external.mapping },
				{ assessRequirements: () => ({ status: "supported" }) },
			);
			const harness = createAlchemyTestHarness({
				providers: external.providers(),
			});
			await harness.withProviderSession(async (session) => {
				const result = await session.deploy(
					"external",
					Effect.gen(function* () {
						const mapped = yield* program;
						if (mapped.primary.bucket?.Type !== "Example.ExistingBucket")
							throw new Error("incorrect resource mapping");
						return {};
					}),
				);
				await result.destroy();
			});
		}
		await deploy(existingUrl);
		expect((await fetch(existingUrl, { method: "HEAD" })).status).toBe(200);
		await deploy(existingUrl);
		expect((await fetch(existingUrl, { method: "HEAD" })).status).toBe(200);
		await expect(deploy(`${origin}/missing-bucket`)).rejects.toThrow(
			/connection could not be verified/i,
		);
		expect((await fetch(existingUrl, { method: "HEAD" })).status).toBe(200);
	} finally {
		if (server.listening)
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
	}
}, 15_000);
