import { types } from "node:util";
import type { Providers } from "@alchemy.run/aws";
import { Cluster, Service, TaskDefinition } from "@alchemy.run/aws/ECS";
import {
	type AlchemyPrimitiveInput,
	type AlchemyPrimitiveMapper,
	snapshotData,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import * as Effect from "effect/Effect";
import { awsBindleMappers } from "./aws.js";

export interface AwsFargateContainerOptions {
	readonly executionRoleArn: string;
	readonly vpcId: string;
	readonly subnets: readonly string[];
	readonly securityGroups: readonly string[];
}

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

/* oxlint-disable anti-slop/no-runtime-typeof */
export function awsFargateContainerMappers<Entrypoint, Requirements>(
	options: AwsFargateContainerOptions,
	base: Readonly<
		Record<string, AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>>
	> = awsBindleMappers<Entrypoint, Requirements>(),
) {
	if (
		typeof base !== "object" ||
		base === null ||
		types.isProxy(base) ||
		(Object.getPrototypeOf(base) !== Object.prototype &&
			Object.getPrototypeOf(base) !== null) ||
		Reflect.ownKeys(base).length > 256
	)
		return invalid("invalid AWS mapper set");
	const merged: Record<
		string,
		AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>
	> = Object.create(null);
	for (const name of Reflect.ownKeys(base)) {
		if (typeof name !== "string" || name === "container")
			return invalid("invalid AWS mapper name");
		const descriptor = Object.getOwnPropertyDescriptor(base, name);
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
			return invalid("AWS mappers must be own data");
		merged[name] = descriptor.value;
	}
	const captured = snapshotData(options);
	if (
		Object.keys(captured).length !== 4 ||
		!/^vpc-[a-f0-9]{8}(?:[a-f0-9]{9})?$/u.test(captured.vpcId) ||
		!/^arn:aws(?:-[a-z0-9]+)*:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]{1,512}$/u.test(
			captured.executionRoleArn,
		) ||
		!Array.isArray(captured.subnets) ||
		captured.subnets.length < 1 ||
		captured.subnets.length > 16 ||
		captured.subnets.some(
			(x) =>
				typeof x !== "string" ||
				!/^subnet-[a-f0-9]{8}(?:[a-f0-9]{9})?$/u.test(x),
		) ||
		!Array.isArray(captured.securityGroups) ||
		captured.securityGroups.length < 1 ||
		captured.securityGroups.length > 5 ||
		captured.securityGroups.some(
			(x) =>
				typeof x !== "string" || !/^sg-[a-f0-9]{8}(?:[a-f0-9]{9})?$/u.test(x),
		)
	)
		return invalid(
			"Fargate requires an execution role, subnets, and security groups",
		);
	const mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: [
			"AWS.ECS.Cluster",
			"AWS.ECS.TaskDefinition",
			"AWS.ECS.Service",
		],
		operations: [],
		annotations: ["hobo:dependency"],
		bindsEntrypoint: false,
		limitations: [
			"Up to sixteen named internal TCP ports and an immutable image; application bindings, service discovery, and public ingress are not implemented.",
			"The host supplies network resources and the execution role. Pricing must cover Fargate, networking, image retrieval, and any external resources.",
		],
		validate: (input) => {
			container(input);
		},
		build: (input) =>
			Effect.gen(function* () {
				const config = container(input);
				const cluster = yield* Cluster(`${input.declaration.name}-cluster`, {});
				const task = yield* TaskDefinition(`${input.declaration.name}-task`, {
					cpu: 256,
					memory: 512,
					networkMode: "awsvpc",
					requiresCompatibilities: ["FARGATE"],
					executionRoleArn: captured.executionRoleArn,
					containerDefinitions: [
						{
							name: "app",
							image: config.image,
							essential: true,
							portMappings: config.ports.map(({ name, port }) => ({
								name,
								containerPort: port,
								protocol: "tcp" as const,
							})),
							environment: config.environment,
						},
					],
				});
				const primary = yield* Service(input.declaration.name, {
					cluster,
					task,
					vpcId: captured.vpcId,
					subnets: [...captured.subnets],
					securityGroups: [...captured.securityGroups],
					assignPublicIp: false,
					desiredCount: 1,
				});
				return {
					primary,
					resources: [cluster, task, primary],
					boundDependencies: [],
				};
			}),
	};
	merged.container = mapper;
	return Object.freeze(merged);
}
/* oxlint-enable anti-slop/no-runtime-typeof */
