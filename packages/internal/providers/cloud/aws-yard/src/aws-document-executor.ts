/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply, anti-slop/no-unknown-returns, anti-slop/no-object-parameters, anti-slop/no-unknown-parameters */

import { randomUUID } from "node:crypto";
import { types } from "node:util";
import * as DynamoDB from "@distilled.cloud/aws/dynamodb";
import {
	ATOMIC_DOCUMENT_MAX_BATCH,
	ATOMIC_DOCUMENT_MAX_BATCH_BYTES,
	ATOMIC_DOCUMENT_MAX_KEY_BYTES,
	ATOMIC_DOCUMENT_MAX_RECORD_BYTES,
	type AtomicDocumentChange,
	type AtomicDocumentExecutor,
} from "@hobo/data-core";
import { acceptSynchronousTrue } from "@hobo/iac-alchemy/node-runtime-boundary";
import * as Effect from "effect/Effect";
import {
	type AwsKvGrant,
	type AwsKvOperation,
	createAwsDynamoKvStore,
	inspectAwsDynamoKvStore,
} from "./aws-kv.js";
import { createAwsRuntimeBoundary } from "./aws-runtime-boundary.js";

export class AwsDocumentExecutorError extends Error {
	constructor(readonly code: string) {
		super(code);
		this.name = "AwsDocumentExecutorError";
	}
}
type KvOptions = Parameters<typeof createAwsDynamoKvStore>[0];
const includes = Array.prototype.includes;
const apply = Reflect.apply;
const encode = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true });
const encodeText = TextEncoder.prototype.encode;
const decodeText = TextDecoder.prototype.decode;
const parse = JSON.parse;
const stringify = JSON.stringify;
const regexTest = RegExp.prototype.test;
const executorIdentities = new WeakMap<object, AwsKvGrant>();
const identityGet = WeakMap.prototype.get;
const identitySet = WeakMap.prototype.set;
export function inspectAwsDynamoDocumentExecutor(
	value: unknown,
): AwsKvGrant | undefined {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	return apply(identityGet, executorIdentities, [value]) as
		| AwsKvGrant
		| undefined;
}
function append<T>(items: T[], value: T): void {
	Object.defineProperty(items, String(items.length), {
		value,
		enumerable: true,
		configurable: true,
		writable: true,
	});
}
function bytes(value: string): Uint8Array {
	return apply(encodeText, encode, [value]);
}
function invalid(): never {
	throw new AwsDocumentExecutorError("AWS_DOCUMENT_INVALID");
}
function itemField(item: object, key: string): unknown {
	const field = Object.getOwnPropertyDescriptor(item, key);
	if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
		return invalid();
	return field.value;
}
function checkedKey(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		apply(regexTest, /[\uD800-\uDFFF]/u, [value]) ||
		Buffer.byteLength(value, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES
	)
		return invalid();
	return value;
}
function checkedValue(value: unknown): string {
	if (
		typeof value !== "string" ||
		apply(regexTest, /[\uD800-\uDFFF]/u, [value]) ||
		Buffer.byteLength(value, "utf8") > ATOMIC_DOCUMENT_MAX_RECORD_BYTES
	)
		return invalid();
	return value;
}

export function createAwsDynamoDocumentExecutor(
	options: KvOptions,
): AtomicDocumentExecutor {
	const kv = createAwsDynamoKvStore(options);
	const grant = inspectAwsDynamoKvStore(kv);
	if (!grant) return invalid();
	const { verify, layer } = options;
	const tableArn = `arn:${grant.partition}:dynamodb:${grant.region}:${grant.accountId}:table/${grant.tableName}`;
	const authorize = (operation: AwsKvOperation, key: string) => {
		try {
			return (
				apply(includes, grant.allow, [operation]) &&
				acceptSynchronousTrue(verify(grant, operation, key))
			);
		} catch {
			return false;
		}
	};
	const boundary = createAwsRuntimeBoundary<"set" | "batch">({
		layer,
		authorize(operation, claim) {
			if (operation === "set") return authorize("set", claim);
			try {
				const claims: { operation: "set" | "delete"; key: string }[] = apply(
					parse,
					JSON,
					[claim],
				);
				for (let i = 0; i < claims.length; i++) {
					const entry = claims[i];
					if (!entry || !authorize(entry.operation, entry.key)) return false;
				}
				return claims.length > 0;
			} catch {
				return false;
			}
		},
		denied: () => new AwsDocumentExecutorError("AWS_DOCUMENT_DENIED"),
		capacity: () => new AwsDocumentExecutorError("AWS_DOCUMENT_CAPACITY"),
		unavailable: () =>
			new AwsDocumentExecutorError("AWS_DOCUMENT_MUTATION_UNKNOWN"),
	});
	const executor: AtomicDocumentExecutor = Object.freeze({
		async get(input: string) {
			const data = await kv.get(checkedKey(input));
			if (data === undefined) return undefined;
			try {
				return apply(decodeText, decode, [data]);
			} catch {
				throw new AwsDocumentExecutorError("AWS_DOCUMENT_READ_UNAVAILABLE");
			}
		},
		async insertIfAbsent(input: string, text: string) {
			const key = checkedKey(input);
			const value = checkedValue(text);
			const effect = DynamoDB.transactWriteItems({
				region: grant.region,
				ClientRequestToken: randomUUID(),
				TransactItems: [
					{
						Put: {
							TableName: tableArn,
							Item: { pk: { S: key }, value: { B: bytes(value) } },
							ConditionExpression: "attribute_not_exists(pk)",
						},
					},
				],
			}).pipe(
				Effect.as(true),
				Effect.catchTag("TransactionCanceledException", (error) => {
					const reasons: unknown = error.CancellationReasons;
					if (
						Array.isArray(reasons) &&
						reasons.length === 1 &&
						reasons[0]?.Code === "ConditionalCheckFailed"
					)
						return Effect.succeed(false);
					return Effect.fail(error);
				}),
			);
			return (await boundary.run("set", key, effect)).value;
		},
		async transact(input: readonly AtomicDocumentChange[]) {
			if (
				!Array.isArray(input) ||
				types.isProxy(input) ||
				Object.getPrototypeOf(input) !== Array.prototype ||
				input.length < 1 ||
				input.length > ATOMIC_DOCUMENT_MAX_BATCH ||
				Reflect.ownKeys(input).length !== input.length + 1
			)
				return invalid();
			const keys: string[] = [];
			const claims: { operation: "set" | "delete"; key: string }[] = [];
			const operations: DynamoDB.TransactWriteItem[] = [];
			let total = 0;
			for (let i = 0; i < input.length; i++) {
				const raw = itemField(input, String(i));
				if (
					typeof raw !== "object" ||
					raw === null ||
					types.isProxy(raw) ||
					Array.isArray(raw) ||
					(Object.getPrototypeOf(raw) !== Object.prototype &&
						Object.getPrototypeOf(raw) !== null) ||
					Reflect.ownKeys(raw).length !== 2
				)
					return invalid();
				const key = checkedKey(itemField(raw, "key"));
				const data = itemField(raw, "value");
				for (let j = 0; j < keys.length; j++)
					if (keys[j] === key) return invalid();
				append(keys, key);
				if (data === undefined) {
					append(claims, { operation: "delete", key });
					append(operations, {
						Delete: { TableName: tableArn, Key: { pk: { S: key } } },
					});
				} else {
					const text = checkedValue(data);
					total += Buffer.byteLength(text, "utf8");
					if (total > ATOMIC_DOCUMENT_MAX_BATCH_BYTES) return invalid();
					append(claims, { operation: "set", key });
					append(operations, {
						Put: {
							TableName: tableArn,
							Item: { pk: { S: key }, value: { B: bytes(text) } },
						},
					});
				}
			}
			let claim = "[";
			for (let i = 0; i < claims.length; i++) {
				const entry = claims[i];
				if (!entry) return invalid();
				if (i > 0) claim += ",";
				claim += `{"operation":${apply(stringify, JSON, [entry.operation])},"key":${apply(stringify, JSON, [entry.key])}}`;
			}
			claim += "]";
			await boundary.run(
				"batch",
				claim,
				DynamoDB.transactWriteItems({
					region: grant.region,
					ClientRequestToken: randomUUID(),
					TransactItems: operations,
				}),
			);
		},
	});
	apply(identitySet, executorIdentities, [executor, grant]);
	return executor;
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply, anti-slop/no-unknown-returns, anti-slop/no-object-parameters, anti-slop/no-unknown-parameters */
