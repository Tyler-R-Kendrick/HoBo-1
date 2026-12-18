/* oxlint-disable anti-slop/no-unsafe-dictionary-type */

import {
	createAtomicDocumentEngine,
	runEngineConformance,
} from "@hobo/data-core";
import { describe, expect, it } from "vitest";
import {
	createAwsDynamoDocumentExecutor,
	inspectAwsDynamoDocumentExecutor,
} from "../src/aws-document-executor.js";
import { localAwsLayer } from "./local-fixture.js";

const grant = {
	tableName: "documents",
	accountId: "000000000000",
	partition: "aws",
	region: "us-east-1",
	resourceEpoch: `sha256:${"a".repeat(64)}`,
	grantEpoch: `sha256:${"b".repeat(64)}`,
	allow: ["get", "set", "delete"] as const,
};
function fixture(verify: (op: string, key: string) => boolean = () => true) {
	const values = new Map<string, string>();
	const committed = new Set<string>();
	const requests: { target: string; body: Record<string, unknown> }[] = [];
	let lose = false;
	let loseOnce = false;
	let onCommit: (() => void) | undefined;
	const fetcher: typeof fetch = async (_url, init) => {
		const target = new Headers(init?.headers).get("x-amz-target") ?? "";
		const body = JSON.parse(String(init?.body));
		requests.push({ target, body });
		if (target.endsWith("GetItem")) {
			const key = body.Key.pk.S as string;
			const value = values.get(key);
			return Response.json(
				value === undefined
					? {}
					: { Item: { pk: { S: key }, value: { B: value } } },
			);
		}
		if (target.endsWith("PutItem")) {
			const key = body.Item.pk.S as string;
			if (values.has(key))
				return Response.json(
					{
						__type:
							"com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException",
						message: "exists",
					},
					{ status: 400 },
				);
			values.set(key, body.Item.value.B);
			return Response.json({});
		}
		if (target.endsWith("TransactWriteItems")) {
			if (committed.has(body.ClientRequestToken))
				return lose
					? Response.json(
							{
								__type: "com.amazonaws.dynamodb.v20120810#InternalServerError",
								message: "lost reply",
							},
							{ status: 500 },
						)
					: Response.json({});
			const next = new Map(values);
			for (const change of body.TransactItems) {
				if (change.Put) {
					if (change.Put.ConditionExpression && next.has(change.Put.Item.pk.S))
						return Response.json(
							{
								__type:
									"com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
								message: "exists",
								CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
							},
							{ status: 400 },
						);
					next.set(change.Put.Item.pk.S, change.Put.Item.value.B);
				} else next.delete(change.Delete.Key.pk.S);
			}
			values.clear();
			for (const [key, value] of next) values.set(key, value);
			committed.add(body.ClientRequestToken);
			onCommit?.();
			if (loseOnce) {
				loseOnce = false;
				return Response.json(
					{
						__type: "com.amazonaws.dynamodb.v20120810#InternalServerError",
						message: "lost reply",
					},
					{ status: 500 },
				);
			}
			if (lose)
				return Response.json(
					{
						__type: "com.amazonaws.dynamodb.v20120810#InternalServerError",
						message: "lost reply",
					},
					{ status: 500 },
				);
			return Response.json({});
		}
		throw Error(`unexpected DynamoDB operation ${target}`);
	};
	const layer = localAwsLayer(fetcher);
	return {
		executor: createAwsDynamoDocumentExecutor({
			grant,
			verify: (_grant, op, key) => verify(op, key),
			layer,
		}),
		requests,
		loseResponse() {
			lose = true;
		},
		loseFirstResponse() {
			loseOnce = true;
		},
		onCommit(callback: () => void) {
			onCommit = callback;
		},
	};
}

describe("DynamoDB atomic document executor", () => {
	it("attests the executor identity and rejects copied or proxied ports", () => {
		const f = fixture();
		expect(inspectAwsDynamoDocumentExecutor(f.executor)).toEqual(grant);
		expect(inspectAwsDynamoDocumentExecutor({ ...f.executor })).toBeUndefined();
		expect(
			inspectAwsDynamoDocumentExecutor(new Proxy(f.executor, {})),
		).toBeUndefined();
	});
	it("uses conditional insert and strongly consistent reads", async () => {
		const f = fixture();
		expect(await f.executor.insertIfAbsent("schema", "hello 😀")).toBe(true);
		expect(await f.executor.insertIfAbsent("schema", "different")).toBe(false);
		expect(await f.executor.get("schema")).toBe("hello 😀");
		expect(f.requests.at(-1)?.body).toMatchObject({
			ConsistentRead: true,
			Key: { pk: { S: "schema" } },
		});
	});
	it("retries a lost conditional insert with the same idempotency token", async () => {
		const f = fixture();
		f.loseFirstResponse();
		expect(await f.executor.insertIfAbsent("schema", "one")).toBe(true);
		const tokens = f.requests
			.filter((request) => request.target.endsWith("TransactWriteItems"))
			.map((request) => request.body.ClientRequestToken);
		expect(tokens.length).toBeGreaterThan(1);
		expect(new Set(tokens).size).toBe(1);
		expect(await f.executor.insertIfAbsent("schema", "other")).toBe(false);
		expect(await f.executor.get("schema")).toBe("one");
	});
	it("authorizes every item before dispatching a single atomic batch", async () => {
		const f = fixture((op, key) => !(op === "delete" && key === "forbidden"));
		await expect(
			f.executor.transact([
				{ key: "good", value: "value" },
				{ key: "forbidden", value: undefined },
			]),
		).rejects.toThrow();
		expect(f.requests).toHaveLength(0);
		await f.executor.transact([
			{ key: "good", value: "value" },
			{ key: "other", value: "second" },
		]);
		expect(f.requests).toHaveLength(1);
		expect(f.requests[0]?.target).toContain("TransactWriteItems");
		expect(await f.executor.get("good")).toBe("value");
	});
	it("does not report success when a grant is revoked after the atomic write", async () => {
		let valid = true;
		const f = fixture(() => valid);
		f.onCommit(() => {
			valid = false;
		});
		await expect(
			f.executor.transact([
				{ key: "one", value: "1" },
				{ key: "two", value: "2" },
			]),
		).rejects.toThrow("AWS_DOCUMENT_MUTATION_UNKNOWN");
		valid = true;
		expect(await f.executor.get("one")).toBe("1");
		expect(await f.executor.get("two")).toBe("2");
	});
	it("treats a lost transaction response as uncertain even after the write took effect", {
		timeout: 20_000,
	}, async () => {
		const f = fixture();
		f.loseResponse();
		await expect(
			f.executor.transact([
				{ key: "one", value: "1" },
				{ key: "two", value: "2" },
			]),
		).rejects.toThrow("AWS_DOCUMENT_MUTATION_UNKNOWN");
		expect(await f.executor.get("one")).toBe("1");
		expect(await f.executor.get("two")).toBe("2");
	});
	it("passes applicable canonical engine conformance through the DynamoDB wire adapter", async () => {
		const report = await runEngineConformance({
			engine: { create: () => createAtomicDocumentEngine(fixture().executor) },
			now: "2026-12-02T00:00:00.000Z",
			onFailure: (id, error) => console.error(id, error),
		});
		expect(report.outcome).toBe("pass");
	});
});
