import { readFile } from "node:fs/promises";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

export async function emulatorConnection() {
	const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
	if (
		endpoint.protocol !== "https:" ||
		!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
	)
		throw new Error("AWS Emulator endpoint must be HTTPS loopback");
	const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
	if (!caPath) throw new Error("AWS Emulator CA is required");
	const ca = await readFile(caPath);
	return { endpoint, ca };
}
export function localAwsLayer(fetch?: typeof globalThis.fetch) {
	const base = Layer.mergeAll(
		Endpoint.of("http://localhost:4566"),
		Credentials.fromCredentials(
			{
				accessKeyId: Redacted.make("local"),
				secretAccessKey: Redacted.make("local"),
			},
			"us-east-1",
		),
		FetchHttpClient.layer,
	);
	return fetch === undefined
		? base
		: Layer.merge(base, Layer.succeed(FetchHttpClient.Fetch, fetch));
}
