/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
import { types } from "node:util";
import type { AsyncBucketWitHost } from "@hobo/runtime-core/bindle-bucket-host";
import {
	AWS_S3_MAX_OBJECT_BYTES,
	AwsS3Error,
	type AwsS3Store,
} from "./aws-s3.js";

type WitObject = Parameters<AsyncBucketWitHost["write"]>[0];
type Denial =
	| "invalid-argument"
	| "forbidden"
	| "capacity-exhausted"
	| "unavailable";
function field(value: unknown, key: string): unknown {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value)
	)
		return undefined;
	const item = Object.getOwnPropertyDescriptor(value, key);
	return item && Object.hasOwn(item, "value") && item.enumerable
		? item.value
		: undefined;
}
function denial(error: unknown): Denial | undefined {
	try {
		if (!(error instanceof AwsS3Error)) return undefined;
		if (error.code === "AWS_S3_DENIED") return "forbidden";
		if (error.code === "AWS_S3_CAPACITY") return "capacity-exhausted";
		if (
			error.code === "AWS_S3_KEY_INVALID" ||
			error.code === "AWS_S3_OBJECT_INVALID"
		)
			return "invalid-argument";
	} catch {}
	return undefined;
}
export function createAwsS3WitHost(store: AwsS3Store): AsyncBucketWitHost {
	return Object.freeze({
		async read(name: string) {
			try {
				const value = await store.read(name);
				return {
					tag: "ok" as const,
					val:
						value === undefined
							? undefined
							: {
									name: value.name,
									contentType: value.contentType,
									digest: value.digest,
									size: BigInt(value.size),
									body: value.body,
								},
				};
			} catch (error) {
				return { tag: "denied" as const, val: denial(error) ?? "unavailable" };
			}
		},
		async write(value: WitObject) {
			const name = field(value, "name");
			const contentType = field(value, "contentType");
			const digest = field(value, "digest");
			const size = field(value, "size");
			const body = field(value, "body");
			if (
				typeof name !== "string" ||
				typeof contentType !== "string" ||
				typeof digest !== "string" ||
				typeof size !== "bigint" ||
				size < 0n ||
				size > BigInt(AWS_S3_MAX_OBJECT_BYTES) ||
				!types.isUint8Array(body) ||
				types.isProxy(body)
			)
				return { tag: "denied" as const, val: "invalid-argument" as const };
			try {
				await store.write({
					name,
					contentType,
					digest,
					size: Number(size),
					body,
				});
				return { tag: "ok" as const };
			} catch (error) {
				const reason = denial(error);
				return reason
					? { tag: "denied" as const, val: reason }
					: { tag: "unknown" as const, val: undefined };
			}
		},
		async delete(name: string) {
			try {
				await store.delete(name);
				return { tag: "ok" as const };
			} catch (error) {
				const reason = denial(error);
				return reason
					? { tag: "denied" as const, val: reason }
					: { tag: "unknown" as const, val: undefined };
			}
		},
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
