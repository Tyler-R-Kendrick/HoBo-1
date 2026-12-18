/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-reflect-apply */
import { Buffer } from "node:buffer";
import { types } from "node:util";
import * as Batch from "@distilled.cloud/aws/batch";
import type { Credentials } from "@distilled.cloud/aws/Credentials";
import * as Retry from "@distilled.cloud/aws/Retry";
import {
	type JobPort,
	type JobSubmitOutcome,
	type JobSubmitRequest,
	parseJobSubmitRequest,
} from "@hobo/core/job";
import { acceptSynchronousTrue } from "@hobo/iac-alchemy/node-runtime-boundary";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Layer from "effect/Layer";
import { createAwsRuntimeBoundary } from "./aws-runtime-boundary.js";

export interface AwsBatchJobGrant {
	readonly queueName: string;
	readonly definitionName: string;
	readonly definitionRevision: string;
	readonly accountId: string;
	readonly partition: string;
	readonly region: string;
	readonly resourceEpoch: string;
	readonly grantEpoch: string;
}

const apply = Reflect.apply;
const exec = RegExp.prototype.exec;
const ownKeys = Reflect.ownKeys;
const descriptor = Object.getOwnPropertyDescriptor;
const getPrototype = Object.getPrototypeOf;
const own = Object.hasOwn;
const isProxy = types.isProxy;
const create = Object.create;
const define = Object.defineProperty;
const freeze = Object.freeze;
const setPrototype = Object.setPrototypeOf;
const patterns = {
	queueName: /^[A-Za-z0-9_-]{1,128}$/u,
	definitionName: /^[A-Za-z0-9_-]{1,128}$/u,
	definitionRevision: /^[1-9][0-9]{0,8}$/u,
	accountId: /^[0-9]{12}$/u,
	partition: /^aws(?:-[a-z0-9]+){0,3}$/u,
	region: /^[a-z0-9-]{3,63}$/u,
	resourceEpoch: /^sha256:[a-f0-9]{64}$/u,
	grantEpoch: /^sha256:[a-f0-9]{64}$/u,
};
const fields = [
	"queueName",
	"definitionName",
	"definitionRevision",
	"accountId",
	"partition",
	"region",
	"resourceEpoch",
	"grantEpoch",
] as const;
const receiptPattern = /^[A-Za-z0-9-]{1,128}$/u;
const submitterGrants = new WeakMap<object, AwsBatchJobGrant>();
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;

export function inspectAwsBatchJobSubmitter(
	value: unknown,
): AwsBatchJobGrant | undefined {
	if (typeof value !== "object" || value === null || isProxy(value))
		return undefined;
	return apply(weakGet, submitterGrants, [value]);
}

function snapshotGrant(input: AwsBatchJobGrant): AwsBatchJobGrant {
	if (
		typeof input !== "object" ||
		input === null ||
		isProxy(input) ||
		(getPrototype(input) !== Object.prototype &&
			getPrototype(input) !== null) ||
		ownKeys(input).length !== fields.length
	)
		throw new TypeError("aws_batch_job.invalid_grant");
	const result = create(null) as AwsBatchJobGrant;
	for (let index = 0; index < fields.length; index++) {
		const key = fields[index];
		if (key === undefined) throw new TypeError("aws_batch_job.invalid_grant");
		const field = descriptor(input, key);
		if (
			!field?.enumerable ||
			!own(field, "value") ||
			typeof field.value !== "string" ||
			apply(exec, patterns[key], [field.value])?.[0] !== field.value
		)
			throw new TypeError("aws_batch_job.invalid_grant");
		const property: PropertyDescriptor = create(null);
		property.value = field.value;
		property.enumerable = true;
		define(result, key, property);
	}
	return freeze(result);
}

function outcome<T extends JobSubmitOutcome>(value: T): T {
	setPrototype(value, null);
	return freeze(value);
}

export function createAwsBatchJobSubmitter(options: {
	readonly grant: AwsBatchJobGrant;
	readonly verify: (grant: AwsBatchJobGrant) => boolean;
	readonly layer: Layer.Layer<Credentials | HttpClient.HttpClient>;
}): JobPort {
	if (
		typeof options !== "object" ||
		options === null ||
		isProxy(options) ||
		(getPrototype(options) !== Object.prototype &&
			getPrototype(options) !== null) ||
		ownKeys(options).length !== 3
	)
		throw new TypeError("aws_batch_job.invalid_options");
	const optionFields = ["grant", "verify", "layer"] as const;
	for (let index = 0; index < optionFields.length; index++) {
		const key = optionFields[index];
		if (key === undefined) throw new TypeError("aws_batch_job.invalid_options");
		const field = descriptor(options, key);
		if (!field?.enumerable || !own(field, "value"))
			throw new TypeError("aws_batch_job.invalid_options");
	}
	const grant = snapshotGrant(options.grant);
	const verify = options.verify;
	if (typeof verify !== "function" || isProxy(verify))
		throw new TypeError("aws_batch_job.invalid_options");
	const denied = new Error("aws_batch_job.denied");
	const capacity = new Error("aws_batch_job.capacity");
	const authorize = () => {
		try {
			return acceptSynchronousTrue(verify(grant));
		} catch {
			return false;
		}
	};
	const boundary = createAwsRuntimeBoundary<"submit">({
		layer: options.layer,
		authorize,
		denied: () => denied,
		capacity: () => capacity,
		unavailable: () => new Error("aws_batch_job.unknown"),
	});
	const queueArn = `arn:${grant.partition}:batch:${grant.region}:${grant.accountId}:job-queue/${grant.queueName}`;
	const definitionArn = `arn:${grant.partition}:batch:${grant.region}:${grant.accountId}:job-definition/${grant.definitionName}:${grant.definitionRevision}`;
	const submitter: JobPort = freeze({
		async submit(input: JobSubmitRequest) {
			let request: ReturnType<typeof parseJobSubmitRequest>;
			try {
				request = parseJobSubmitRequest(input);
			} catch {
				return outcome({ status: "rejected", code: "invalid-argument" });
			}
			try {
				const message: Batch.SubmitJobRequest & { region: string } = {
					jobName: `hobo-${request.attemptId}`,
					jobQueue: queueArn,
					jobDefinition: definitionArn,
					region: grant.region,
					containerOverrides: {
						environment: [
							{
								name: "HOBO_JOB_PAYLOAD_BASE64",
								value: Buffer.from(request.payload).toString("base64"),
							},
							{ name: "HOBO_JOB_ATTEMPT_ID", value: request.attemptId },
						],
					},
				};
				const response = (
					await boundary.run(
						"submit",
						request.attemptId,
						Batch.submitJob(message).pipe(Retry.none),
					)
				).value;
				if (
					response.jobName !== message.jobName ||
					typeof response.jobId !== "string" ||
					apply(exec, receiptPattern, [response.jobId])?.[0] !== response.jobId
				)
					throw new Error("aws_batch_job.invalid_receipt");
				boundary.beforeReturn("submit", request.attemptId);
				return outcome({
					status: "accepted",
					attemptId: request.attemptId,
					receipt: response.jobId,
				});
			} catch (error) {
				if (error === denied)
					return outcome({ status: "rejected", code: "unauthorized" });
				if (error === capacity)
					return outcome({ status: "rejected", code: "capacity" });
				return outcome({ status: "unknown", attemptId: request.attemptId });
			}
		},
	});
	apply(weakSet, submitterGrants, [submitter, grant]);
	return submitter;
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-reflect-apply */
