import { Buffer } from "node:buffer";
import type { Providers } from "@alchemy.run/cloudflare";
import { Container } from "@alchemy.run/cloudflare/Containers";
import {
	type AlchemyPrimitiveInput,
	type AlchemyPrimitiveMapper,
	snapshotData,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import * as Effect from "effect/Effect";

function invalid(message: string): never {
	throw new AlchemyIacError("PRIMITIVE_UNSUPPORTED", message);
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
function container(input: AlchemyPrimitiveInput<unknown, unknown>) {
	const annotation = input.declaration.annotations[0];
	if (
		input.declaration.annotations.length !== 1 ||
		annotation?.provider !== "hobo" ||
		annotation.option !== "dependency" ||
		Object.keys(input.dependencyDeclarations).length !== 0
	)
		return invalid("a standalone container dependency is required");
	const data = snapshotData(annotation.config) as Record<string, unknown>;
	const allowed = new Set(["runtime", "kind", "image", "endpoints", "env"]);
	if (
		Object.keys(data).some((key) => !allowed.has(key)) ||
		data.runtime !== "oci" ||
		data.kind !== "container" ||
		typeof data.image !== "string" ||
		data.image.length > 1024 ||
		!/^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[0-9a-f]{64}$/u.test(data.image)
	)
		return invalid("containers require an immutable image digest");
	if (
		typeof data.endpoints !== "object" ||
		data.endpoints === null ||
		Array.isArray(data.endpoints)
	)
		return invalid("bounded internal container endpoints are required");
	const endpoints = Object.entries(data.endpoints);
	if (endpoints.length < 1 || endpoints.length > 16)
		return invalid("one to sixteen internal container endpoints are required");
	const ports: { name: string; port: number }[] = [];
	for (const [endpointName, endpointValue] of endpoints) {
		if (
			!/^[a-z][a-z0-9-]{0,62}$/u.test(endpointName) ||
			typeof endpointValue !== "object" ||
			endpointValue === null ||
			Array.isArray(endpointValue)
		)
			return invalid("invalid container endpoint");
		const endpoint = endpointValue as Record<string, unknown>;
		if (
			Object.keys(endpoint).some(
				(key) => key !== "port" && key !== "external",
			) ||
			(endpoint.external !== undefined && endpoint.external !== false) ||
			typeof endpoint.port !== "number" ||
			!Number.isInteger(endpoint.port) ||
			endpoint.port < 1 ||
			endpoint.port > 65535
		)
			return invalid("only bounded internal TCP endpoints are supported");
		if (ports.some((port) => port.port === endpoint.port))
			return invalid("container endpoint ports must be distinct");
		ports.push({ name: endpointName, port: endpoint.port });
	}
	ports.sort((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	const env = data.env;
	if (
		env !== undefined &&
		(typeof env !== "object" || env === null || Array.isArray(env))
	)
		return invalid("invalid container environment");
	const entries = Object.entries(env ?? {});
	if (
		entries.length > 64 ||
		entries.some(
			([name, value]) =>
				!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name) ||
				typeof value !== "string" ||
				Buffer.byteLength(value, "utf8") > 4096 ||
				Buffer.from(value, "utf8").toString("utf8") !== value ||
				value.includes("\u0000"),
		)
	)
		return invalid("container environment exceeds supported bounds");
	return {
		image: data.image,
		ports,
		environment: entries.map(([name, value]) => ({
			name,
			value: value as string,
		})),
	};
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */

export function cloudflareContainerMapper<
	Entrypoint,
	Requirements,
>(): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	const mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: ["Cloudflare.Container"],
		operations: [],
		annotations: ["hobo:dependency"],
		bindsEntrypoint: false,
		limitations: [
			"A pinned image and up to sixteen private TCP ports are provisioned; application bindings, service discovery, and public ingress are not implemented.",
			"The host must manage container execution and pricing must cover compute, image transfer, and external resources.",
		],
		validate(input) {
			container(input);
		},
		build: (input) =>
			Effect.gen(function* () {
				const config = container(input);
				const primary = yield* Container(input.declaration.name, {
					image: config.image,
					ports: config.ports,
					environmentVariables: config.environment,
					network: { assignIpv4: "none", assignIpv6: "none", mode: "private" },
				}).Application;
				return { primary, resources: [primary], boundDependencies: [] };
			}),
	};
	return Object.freeze(mapper);
}
