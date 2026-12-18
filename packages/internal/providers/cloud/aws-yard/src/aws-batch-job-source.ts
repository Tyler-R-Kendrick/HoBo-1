/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
import { Buffer } from "node:buffer";
import { types } from "node:util";
import { JOB_MAX_PAYLOAD_BYTES, parseJobSubmitRequest } from "@hobo/core/job";
import type { BindleForAlchemy } from "@hobo/iac-alchemy-contracts/bindle-contract";
import { type AwsHttpGraph, captureAwsHttpGraph } from "./aws-http-graph.js";
import {
	type AwsHttpEntrypoint,
	createAwsBindleApplication,
} from "./aws-http-runtime.js";
import {
	type AwsHttpSourceOptions,
	defineAwsJobRuntimeSource,
} from "./aws-http-source.js";

export { awsHttpBindings as awsJobBindings } from "./aws-http-runtime.js";

export interface AwsBatchJobSource {
	run(environment: Readonly<Record<string, string | undefined>>): Promise<void>;
}
const sources = new WeakMap<object, AwsHttpGraph>();
const apply = Reflect.apply;
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
const descriptor = Object.getOwnPropertyDescriptor;
const own = Object.hasOwn;
const freeze = Object.freeze;
const base64Pattern =
	/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?![\s\S])/u;

export function inspectAwsBatchJobSource(
	value: unknown,
): AwsHttpGraph | undefined {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	return apply(weakGet, sources, [value]);
}

export function defineAwsBatchJobSource<Requirements>(options: {
	readonly bindle: BindleForAlchemy<AwsHttpEntrypoint, Requirements>;
	readonly jobName: string;
	readonly resolveStores?: AwsHttpSourceOptions<Requirements>["resolveStores"];
	readonly verifyBinding?: AwsHttpSourceOptions<Requirements>["verifyBinding"];
}): AwsBatchJobSource {
	if (
		!options ||
		typeof options !== "object" ||
		types.isProxy(options) ||
		![2, 4].includes(Reflect.ownKeys(options).length)
	)
		throw new TypeError("aws_batch_source.invalid_options");
	for (const key of ["bindle", "jobName"]) {
		const field = descriptor(options, key);
		if (!field?.enumerable || !own(field, "value"))
			throw new TypeError("aws_batch_source.invalid_options");
	}
	const resolver = descriptor(options, "resolveStores");
	const verifier = descriptor(options, "verifyBinding");
	const hasResolver =
		!!resolver &&
		own(resolver, "value") &&
		resolver.enumerable &&
		typeof resolver.value === "function" &&
		!types.isProxy(resolver.value);
	const hasVerifier =
		!!verifier &&
		own(verifier, "value") &&
		verifier.enumerable &&
		typeof verifier.value === "function" &&
		!types.isProxy(verifier.value);
	if (
		(Reflect.ownKeys(options).length === 4 && (!hasResolver || !hasVerifier)) ||
		(Reflect.ownKeys(options).length === 2 && (resolver || verifier))
	)
		throw new TypeError("aws_batch_source.invalid_options");
	const graph = captureAwsHttpGraph(options.bindle, options.jobName, "job");
	if (graph.bindings.length !== 0 && (!hasResolver || !hasVerifier))
		throw new Error("aws_batch_source.dependencies_unsupported");
	const application =
		graph.bindings.length === 0
			? createAwsBindleApplication(
					{
						bindle: graph.bindle,
						applicationName: graph.applicationName,
						stores: {},
						verifyBinding: () => false,
					},
					"job",
				)
			: undefined;
	const resolveStores = hasResolver
		? (resolver.value as AwsHttpSourceOptions<Requirements>["resolveStores"])
		: undefined;
	const verifyBinding = hasVerifier
		? (verifier.value as AwsHttpSourceOptions<Requirements>["verifyBinding"])
		: undefined;
	let started = false;
	const source: AwsBatchJobSource = freeze({
		async run(environment: Readonly<Record<string, string | undefined>>) {
			if (
				!environment ||
				typeof environment !== "object" ||
				types.isProxy(environment) ||
				Array.isArray(environment)
			)
				throw new TypeError("aws_batch_source.invalid_environment");
			const attempt = descriptor(environment, "HOBO_JOB_ATTEMPT_ID");
			const encoded = descriptor(environment, "HOBO_JOB_PAYLOAD_BASE64");
			if (
				!attempt ||
				!own(attempt, "value") ||
				!encoded ||
				!own(encoded, "value") ||
				typeof encoded.value !== "string" ||
				encoded.value.length > Math.ceil(JOB_MAX_PAYLOAD_BYTES / 3) * 4 ||
				!base64Pattern.test(encoded.value)
			)
				throw new TypeError("aws_batch_source.invalid_environment");
			const bytes = Buffer.from(encoded.value, "base64");
			if (bytes.toString("base64") !== encoded.value)
				throw new TypeError("aws_batch_source.invalid_environment");
			const request = parseJobSubmitRequest({
				attemptId: attempt.value,
				payload: bytes,
			});
			if (started) throw new Error("aws_batch_source.already_started");
			started = true;
			const runtime =
				application ??
				(resolveStores && verifyBinding
					? defineAwsJobRuntimeSource({
							bindle: graph.bindle,
							applicationName: graph.applicationName,
							environment,
							resolveStores,
							verifyBinding,
						})
					: undefined);
			if (!runtime)
				throw new Error("aws_batch_source.dependencies_unsupported");
			const response = await runtime.fetch(
				new Request("https://hobo.invalid/job", {
					method: "POST",
					headers: {
						"content-type": "application/octet-stream",
						"hobo-job-attempt": request.attemptId,
					},
					body: Uint8Array.from(request.payload),
				}),
			);
			if (!response.ok) throw new Error("aws_batch_source.job_failed");
		},
	});
	apply(weakSet, sources, [source, graph]);
	return source;
}
