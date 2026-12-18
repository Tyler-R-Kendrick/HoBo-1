import {
	type HttpTransport,
	parseResolveRequest,
	type TransportRequest,
} from "@hobo/core";
import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import {
	AWS_LAMBDA_PRODUCT_ID,
	awsResolverRegistry,
	executeLambdaRelease,
	type LambdaReleaseStep,
	type LambdaReleaseTarget,
	lambdaReleaseCapabilities,
} from "../src/index.js";

const region = "us-east-1";
const account = "123456789012";
const functionArn = `arn:aws:lambda:${region}:${account}:function:app`;
const owner = `sha256:${"b".repeat(64)}`;
const artifact = `sha256:${"c".repeat(64)}`;
const image = `${account}.dkr.ecr.${region}.amazonaws.com/app@sha256:${"a".repeat(64)}`;
const role = `arn:aws:iam::${account}:role/hosting`;
const desired = {
	image,
	executionRoleArn: role,
	memoryMb: 512,
	timeoutSeconds: 30,
	reservedConcurrency: 2,
	architecture: "arm64",
	ownershipRef: owner,
	artifactDigest: artifact,
};
function request(changes: JsonObject = {}, physicalId?: string) {
	const ref = {
		slot: "service",
		productId: AWS_LAMBDA_PRODUCT_ID,
		logicalId: "app",
	};
	return parseResolveRequest({
		ref: physicalId === undefined ? ref : { ...ref, physicalId },
		desired: { ...desired, ...changes },
		credentialRef: "secret://hosting/aws",
	});
}
function resolver() {
	const value = awsResolverRegistry({
		region,
		resolveCredential: async () => ({
			accessKeyId: "AKIAEXAMPLEKEYID12345",
			secretAccessKey: "secret-material-never-persisted",
		}),
		nowMs: Date.parse("2026-10-29T00:00:00Z"),
	}).get(AWS_LAMBDA_PRODUCT_ID);
	if (!value) throw new Error("missing Lambda hosting resolver");
	return value;
}
function record(
	overrides: JsonObject = {},
	fields: JsonObject = {},
): JsonObject {
	return {
		Configuration: {
			FunctionName: "app",
			FunctionArn: functionArn,
			PackageType: "Image",
			Role: role,
			MemorySize: 512,
			Timeout: 30,
			Architectures: ["arm64"],
			State: "Active",
			LastUpdateStatus: "Successful",
			RevisionId: "revision-1",
			...fields,
		},
		Code: { ImageUri: image, ResolvedImageUri: image },
		Concurrency: { ReservedConcurrentExecutions: 2 },
		Tags: { "hobo:owner": owner, "hobo:artifact": artifact },
		...overrides,
	};
}
function response(body: JsonObject, status = 200) {
	return { status, headers: {}, body: JSON.stringify(body) };
}
function api(
	options: {
		initial?: JsonObject;
		loseCreateAck?: boolean;
		retainAfterDelete?: boolean;
	} = {},
) {
	let stored = options.initial;
	let lost = false;
	const calls: TransportRequest[] = [];
	const transport: HttpTransport = async (call) => {
		calls.push(call);
		if (call.method === "GET")
			return stored === undefined ? response({}, 404) : response(stored);
		if (call.method === "POST") {
			stored = record({ Concurrency: {} });
			if (options.loseCreateAck && !lost) {
				lost = true;
				throw new Error("connection reset after commit");
			}
			return response({}, 201);
		}
		if (call.method === "DELETE") {
			if (!options.retainAfterDelete) stored = undefined;
			return { status: 204, headers: {}, body: "" };
		}
		const body = parseJsonObject(call.body ?? "{}");
		if (new URL(call.url).pathname.endsWith("/concurrency")) {
			stored = {
				...stored,
				Concurrency: {
					ReservedConcurrentExecutions: body.ReservedConcurrentExecutions ?? 0,
				},
			};
			return response({
				ReservedConcurrentExecutions: body.ReservedConcurrentExecutions ?? 0,
			});
		}
		stored = record({
			Code: {
				ImageUri: body.ImageUri ?? image,
				ResolvedImageUri: body.ImageUri ?? image,
			},
		});
		return response({});
	};
	return { transport, calls };
}
describe("Lambda container-image hosting resolver", () => {
	it("reports the independently observed image digest separately from deployment metadata", async () => {
		const observed = await resolver().read?.(
			request(),
			api({ initial: record() }).transport,
		);
		expect(observed?.outputs).toMatchObject({
			artifactDigest: `sha256:${"a".repeat(64)}`,
			artifactMarker: artifact,
		});
		const missing = await resolver().read?.(
			request(),
			api({ initial: record({ Code: { ImageUri: "repo/app:latest" } }) })
				.transport,
		);
		expect(missing?.outputs.artifactDigest).toBeUndefined();
		expect(missing?.outputs.ready).toBe(false);
	});
	it("creates one digest-pinned function with explicit capacity and ownership, then converges", async () => {
		const fake = api();
		const first = await resolver().reconcile(request(), fake.transport);
		const second = await resolver().reconcile(request(), fake.transport);
		expect(first).toMatchObject({
			action: "create",
			physicalId: functionArn,
			outputs: { ready: true, operationConfirmed: true },
		});
		expect(second.action).toBe("adopt");
		const creates = fake.calls.filter((call) => call.method === "POST");
		expect(creates).toHaveLength(1);
		expect(parseJsonObject(creates[0]?.body ?? "{}")).toMatchObject({
			FunctionName: "app",
			PackageType: "Image",
			Role: role,
			Code: { ImageUri: image },
			MemorySize: 512,
			Timeout: 30,
			Tags: { "hobo:owner": owner },
		});
	});
	it("recovers a lost create acknowledgement without another create", async () => {
		const fake = api({ loseCreateAck: true });
		await expect(
			resolver().reconcile(request(), fake.transport),
		).rejects.toThrow("connection reset");
		expect(
			(await resolver().reconcile(request(), fake.transport)).outputs.ready,
		).toBe(true);
		expect(fake.calls.filter((call) => call.method === "POST")).toHaveLength(1);
	});
	it("requires immutable artifacts and explicit bounded capacity before network I/O", async () => {
		for (const changes of [
			{ image: `${image.split("@")[0]}:latest` },
			{ memoryMb: 0 },
			{ timeoutSeconds: 901 },
			{ executionRoleArn: "unknown-role" },
			{ architecture: "other" },
		]) {
			const fake = api();
			await expect(
				resolver().reconcile(request(changes), fake.transport),
			).rejects.toThrow();
			expect(fake.calls).toHaveLength(0);
		}
	});
	it("rejects a wrongly typed Lambda setting before resolving credentials", async () => {
		let credentialCalls = 0;
		const lambda = awsResolverRegistry({
			region,
			resolveCredential: async () => {
				credentialCalls += 1;
				return {
					accessKeyId: "AKIAEXAMPLEKEYID12345",
					secretAccessKey: "secret-material-never-persisted",
				};
			},
			nowMs: Date.parse("2026-10-29T00:00:00Z"),
		}).get(AWS_LAMBDA_PRODUCT_ID);
		if (!lambda) throw new Error("missing Lambda hosting resolver");
		const fake = api();
		await expect(
			lambda.reconcile(request({ memoryMb: "512" }), fake.transport),
		).rejects.toThrow(/desired.memoryMb must be an integer/);
		expect(credentialCalls).toBe(0);
		expect(fake.calls).toHaveLength(0);
	});
	it.each([
		["Code", { Code: "malformed" }],
		["Concurrency", { Concurrency: "malformed" }],
	])(
		"refuses a malformed native %s object without writing",
		async (_field, changes) => {
			const fake = api({ initial: record(changes) });
			await expect(
				resolver().reconcile(request(), fake.transport),
			).rejects.toThrow(/not an object/);
			expect(fake.calls.map((call) => call.method)).toEqual(["GET"]);
		},
	);
	it("rejects a foreign account or ownership before adopting or retiring", async () => {
		const fake = api({
			initial: record({ Tags: { "hobo:owner": "another-owner" } }),
		});
		await expect(resolver().delete(request(), fake.transport)).rejects.toThrow(
			/ownership/,
		);
		expect(fake.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
		await expect(
			resolver().read?.(
				request({}, functionArn.replace(account, "999999999999")),
				fake.transport,
			),
		).rejects.toThrow(/scope/);
	});
	it("does not call an active endpoint ready until provider initialization settles", async () => {
		const fake = api({
			initial: record({
				Configuration: {
					FunctionName: "app",
					FunctionArn: functionArn,
					PackageType: "Image",
					State: "Pending",
					LastUpdateStatus: "InProgress",
				},
			}),
		});
		expect(
			(await resolver().read?.(request(), fake.transport))?.outputs,
		).toMatchObject({ ready: false, operationConfirmed: false });
	});
	it("fences image updates with the observed provider revision", async () => {
		const fake = api({ initial: record() });
		const next = image.replace("a".repeat(64), "c".repeat(64));
		expect(
			(await resolver().reconcile(request({ image: next }), fake.transport))
				.outputs.ready,
		).toBe(true);
		const update = fake.calls.find((call) => call.method === "PUT");
		expect(new URL(update?.url ?? "https://invalid.example").pathname).toBe(
			"/2015-03-31/functions/app/code",
		);
		expect(parseJsonObject(update?.body ?? "{}")).toMatchObject({
			ImageUri: next,
			RevisionId: "revision-1",
		});
	});
	it("requires a new immutable target for combined code and capacity changes", async () => {
		const fake = api({ initial: record() });
		await expect(
			resolver().reconcile(
				request({
					image: image.replace("a".repeat(64), "c".repeat(64)),
					memoryMb: 1024,
				}),
				fake.transport,
			),
		).rejects.toThrow(/new immutable target/);
		expect(fake.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
	});
	it("confirms retirement with an independent absent read", async () => {
		const fake = api({ initial: record() });
		await resolver().delete(request(), fake.transport);
		expect(fake.calls.map((call) => call.method)).toEqual([
			"GET",
			"DELETE",
			"GET",
		]);
		await expect(
			resolver().delete(
				request(),
				api({ initial: record(), retainAfterDelete: true }).transport,
			),
		).rejects.toThrow(/retirement is not confirmed/);
	});
	it("does not rewrite an unchanged configuration when provider initialization failed", async () => {
		const fake = api({
			initial: record({}, { State: "Failed", LastUpdateStatus: "Failed" }),
		});
		const result = await resolver().reconcile(request(), fake.transport);
		expect(result.outputs.ready).toBe(false);
		expect(fake.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
	});
	it("does not retire a reused function carrying another artifact", async () => {
		const fake = api({
			initial: record({
				Tags: {
					"hobo:owner": owner,
					"hobo:artifact": `sha256:${"d".repeat(64)}`,
				},
			}),
		});
		await expect(resolver().delete(request(), fake.transport)).rejects.toThrow(
			/artifact/,
		);
		expect(fake.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
	});
});

const target: LambdaReleaseTarget = {
	account,
	region,
	name: "app",
	alias: "live",
	ownershipRef: owner,
	credentialRef: "owner://AWS_RELEASE",
	executionRoleArn: role,
	architecture: "arm64",
	memoryMb: 512,
	timeoutSeconds: 30,
	reservedConcurrency: 2,
	estimatedCostMinor: 250,
	costCeilingMinor: 250,
	currency: "USD",
};
const ecr = {
	kind: "image",
	digest: `sha256:${"a".repeat(64)}`,
	imageUri: image,
} as const;
const oldImage = image.replace(ecr.digest, artifact);
const prior = { ...ecr, digest: artifact, imageUri: oldImage };
const zip = {
	kind: "zip",
	runtime: "nodejs22.x",
	handler: "index.handler",
	digest:
		"sha256:867bce0fbcca3e6b239c96b86760ce7cd80b780c3649efebf3911543fdd4d8ea",
} as const;
const zipBody =
	"UEsDBBQAAAAAAAAAIQAqWTvtIgAAACIAAAAIAAAAaW5kZXguanNleHBvcnRzLmhhbmRsZXIgPSAoKSA9PiAiZXhhbXBsZSI7UEsBAhQDFAAAAAAAAAAhACpZO+0iAAAAIgAAAAgAAAAAAAAAAAAAAIABAAAAAGluZGV4LmpzUEsFBgAAAAABAAEANgAAAEgAAAAAAA==";
const codeHash = "hnvOD7zKPmsjnJa4Z2DOfNgLeAw2Se/r85EVQ/3U2Oo=";
const shift = {
	action: "shift",
	version: "8",
	artifact: ecr,
	aliasRevision: "a1",
	percent: 5,
} as const;
const publish = {
	action: "deploy",
	artifact: ecr,
	revision: "revision-1",
	operationId: artifact,
} as const;

function versionApi(
	options: {
		zip?: boolean;
		stale?: boolean;
		lost?: boolean;
		invisible?: boolean;
		lag?: boolean;
		throttle?: boolean;
		primary?: JsonObject;
		candidate?: JsonObject;
		latest?: JsonObject;
		ownership?: string;
		wrongImage?: boolean;
		rejectWrite?: boolean;
	} = {},
) {
	const calls: TransportRequest[] = [];
	const writes: JsonObject[] = [];
	const credentials: string[] = [];
	let alias: JsonObject = {
		AliasArn: `${functionArn}:live`,
		Name: "live",
		FunctionVersion: "7",
		RevisionId: "a1",
	};
	let marker = "";
	let stale = options.stale;
	let revision = "revision-1";
	const transport: HttpTransport = async (call) => {
		calls.push(call);
		const url = new URL(call.url);
		if (options.throttle) return response({}, 429);
		const payload = parseJsonObject(call.body ?? "{}");
		if (call.method !== "GET") writes.push(payload);
		if (url.pathname.endsWith("/aliases/live")) {
			if (call.method === "PUT") {
				if (options.rejectWrite) return response({}, 412);
				if (!options.lag)
					alias = Object.assign(Object.create(null), alias, payload, {
						RevisionId: `a${writes.length + 1}`,
					});
			}
			return response(alias);
		}
		if (url.pathname.endsWith("/versions")) {
			if (call.method === "POST") {
				marker = String(payload.Description);
				if (options.lost)
					throw new Error("lost provider reply with private diagnostic");
				return response({ Version: "8" }, 201);
			}
			if (!url.searchParams.has("Marker"))
				return response({
					Versions: [{ Version: "$LATEST" }],
					NextMarker: "next/page",
				});
			return response({
				Versions:
					!marker || options.invisible
						? []
						: [{ Version: "8", Description: marker }],
			});
		}
		if (url.pathname.endsWith("/code")) {
			stale = false;
			revision = "revision-2";
			return response({});
		}
		const version = url.searchParams.get("Qualifier");
		const resolved =
			version === "7" || stale || options.wrongImage ? oldImage : image;
		return response(
			record(
				{
					Tags: { "hobo:owner": options.ownership ?? owner },
					Code: { ImageUri: image, ResolvedImageUri: resolved },
				},
				{
					...(options.zip
						? { PackageType: "Zip", Runtime: zip.runtime, Handler: zip.handler }
						: undefined),
					RevisionId: revision,
					CodeSha256: stale ? "stale" : codeHash,
					FunctionArn: version ? `${functionArn}:${version}` : functionArn,
					Version: version ?? "$LATEST",
					Description: marker,
					...(version === "7"
						? options.primary
						: version
							? options.candidate
							: options.latest),
				},
			),
		);
	};
	const run = (
		step: LambdaReleaseStep,
		overrides: Partial<LambdaReleaseTarget> = {},
	) =>
		executeLambdaRelease({ ...target, ...overrides }, step, {
			region,
			transport,
			nowMs: Date.parse("2026-10-29T00:00:00Z"),
			resolveCredential: async (ref) => {
				credentials.push(ref);
				return {
					accessKeyId: "AKIAEXAMPLEKEYID12345",
					secretAccessKey: "secret-material-never-persisted",
				};
			},
		});
	return { calls, writes, run, credentials };
}

describe("Lambda numbered versions and alias traffic", () => {
	it("advertises supported D01 actions and adopts only verified versions without writes", async () => {
		const f = versionApi();
		expect(lambdaReleaseCapabilities(target, ecr, "production")).toContainEqual(
			expect.objectContaining({
				type: "oci",
				operation: "shift",
				unit: "requests",
				percentages: [5, 25, 100],
				recovery: "restore",
			}),
		);
		expect(lambdaReleaseCapabilities(target, zip, "production")).toContainEqual(
			expect.objectContaining({
				type: "lambda",
				operation: "upload",
				runtime: zip.runtime,
				mediaType: "application/zip",
				assurance: "identical-bytes",
			}),
		);
		expect(
			lambdaReleaseCapabilities(target, { ...zip, handler: "" }, "production"),
		).toEqual([]);
		expect(
			await f.run({ action: "adopt", version: "8", artifact: ecr }),
		).toEqual({
			state: "succeeded",
			version: "8",
			alias: { version: "7", revision: "a1" },
		});
		expect(f.credentials).toEqual([target.credentialRef]);
		expect(f.writes).toEqual([]);
		expect(
			f.calls.every(
				(call) =>
					new URL(call.url).host === `lambda.${region}.amazonaws.com` &&
					!!call.headers?.authorization,
			),
		).toBe(true);
	});
	it("stages unchanged ZIP bytes with a guard then publishes using the observed code hash", async () => {
		const f = versionApi({ zip: true, stale: true });
		expect(
			await f.run({
				action: "upload",
				bytes: Buffer.from(zipBody, "base64"),
				artifact: zip,
				revision: "revision-1",
			}),
		).toEqual({ state: "staged", revision: "revision-2" });
		expect(
			await f.run({
				...publish,
				action: "publish",
				artifact: zip,
				revision: "revision-2",
			}),
		).toMatchObject({ state: "succeeded", version: "8" });
		expect(f.writes).toEqual([
			{ ZipFile: zipBody, RevisionId: "revision-1", Publish: false },
			{
				RevisionId: "revision-2",
				CodeSha256: codeHash,
				Description: `hobo:${artifact}`,
			},
		]);
	});
	it("reconciles a lost publish by receipt, including a restart and paged version listing", async () => {
		const f = versionApi({ lost: true, stale: true });
		expect(
			await f.run({ action: "stage", revision: "revision-1", artifact: ecr }),
		).toEqual({ state: "staged", revision: "revision-2" });
		const next = { ...publish, revision: "revision-2" };
		const result = await f.run(next);
		expect(result).toMatchObject({ state: "succeeded", version: "8" });
		expect(await f.run({ ...next, action: "reconcile" })).toEqual(result);
		expect(await f.run(next)).toEqual(result);
		expect(f.writes).toEqual([
			{ ImageUri: image, RevisionId: "revision-1", Publish: false },
			{
				RevisionId: "revision-2",
				Description: `hobo:${artifact}`,
				CodeSha256: codeHash,
			},
		]);
		expect(
			f.calls.some((call) => call.url.includes("Marker=next%2Fpage")),
		).toBe(true);
	});
	it("does not reissue an ambiguous publish without version evidence", async () => {
		const f = versionApi({ lost: true, invisible: true });
		const expected = { state: "uncertain", reason: "UNKNOWN_OUTCOME" };
		expect(await f.run(publish)).toEqual(expected);
		expect(await f.run({ ...publish, action: "reconcile" })).toEqual(expected);
		expect(f.writes).toHaveLength(1);
	});
	it("observes guarded 5%, 25%, 100% shifts and restores the numbered predecessor", async () => {
		const f = versionApi();
		for (const [index, percent] of ([5, 25, 100] as const).entries()) {
			const observed = await f.run({
				...shift,
				percent,
				aliasRevision: `a${index + 1}`,
			});
			expect(observed).toEqual({
				state: "succeeded",
				version: "8",
				alias: {
					version: percent === 100 ? "8" : "7",
					revision: `a${index + 2}`,
					...(percent === 100
						? undefined
						: { split: { version: "8", percent } }),
				},
			});
		}
		const restore = {
			action: "restore",
			aliasRevision: "a4",
			version: "7",
			artifact: prior,
		} as const;
		expect(await f.run(restore)).toEqual({
			state: "succeeded",
			version: "7",
			alias: { revision: "a5", version: "7" },
		});
		expect(await f.run(restore)).toEqual({
			state: "blocked",
			reason: "CONFLICT",
		});
		expect(f.writes).toEqual(
			[0.05, 0.25, 0, 0].map((weight, index) => ({
				FunctionVersion: index === 2 ? "8" : "7",
				RevisionId: `a${index + 1}`,
				RoutingConfig: {
					AdditionalVersionWeights: weight ? { "8": weight } : {},
				},
			})),
		);
		expect(
			f.calls
				.filter((call) => call.method !== "GET")
				.every((call) => new URL(call.url).pathname.endsWith("/aliases/live")),
		).toBe(true);
	});
	it("refuses incompatible versions, allocation drift, mutable inputs, foreign owners and bad digests without writes", async () => {
		for (const options of [
			{ primary: { Role: `${role}2` } },
			{ primary: { DeadLetterConfig: { TargetArn: "different" } } },
			{ candidate: { Role: `${role}-other` } },
			{ latest: { Timeout: 60 } },
			{ ownership: artifact },
			{ wrongImage: true },
		]) {
			const f = versionApi(options);
			expect(await f.run(shift)).toMatchObject({ state: "blocked" });
			expect(f.writes).toEqual([]);
		}
		const f = versionApi({ zip: true, candidate: { CodeSha256: "other" } });
		expect(await f.run({ ...shift, artifact: zip })).toEqual({
			state: "blocked",
			reason: "INTEGRITY_MISMATCH",
		});
		expect(f.writes).toEqual([]);
	});
	it("rejects out-of-scope, over-budget or corrupt requests before resolving credentials", async () => {
		const f = versionApi();
		for (const changes of [
			{ account: "111111111111" },
			{ region: "us-west-1" },
			{ credentialRef: "secret://other" },
			{ reservedConcurrency: 0 },
			{ executionRoleArn: role.replace(account, "000000000000") },
			{ alias: "$LATEST" },
		]) {
			expect(await f.run(shift, changes)).toMatchObject({ state: "blocked" });
		}
		expect(await f.run(shift, { costCeilingMinor: 249 })).toEqual({
			state: "blocked",
			reason: "OVER_BUDGET",
		});
		for (const imageUri of [
			image.replace(region, "eu-west-1"),
			image.replace(account, "111111111111"),
			`${image.split("@")[0]}:latest`,
		]) {
			expect(await f.run({ ...shift, artifact: { ...ecr, imageUri } })).toEqual(
				{ state: "blocked", reason: "WRONG_TARGET" },
			);
		}
		expect(await f.run({ ...shift, version: "$LATEST" })).toMatchObject({
			state: "blocked",
		});
		expect(
			await f.run({ ...shift, artifact: { ...zip, handler: "" } }),
		).toEqual({ state: "blocked", reason: "INCOMPATIBLE" });
		expect(
			await f.run({
				action: "upload",
				artifact: zip,
				bytes: Buffer.from("changed"),
				revision: "revision-1",
			}),
		).toEqual({ state: "blocked", reason: "INTEGRITY_MISMATCH" });
		expect(f.credentials).toEqual([]);
		expect(f.calls).toEqual([]);
	});
	it("bounds throttling and holds pending updates without a publish or alias write", async () => {
		const busy = versionApi({ latest: { LastUpdateStatus: "InProgress" } });
		const throttled = versionApi({ throttle: true });
		expect(await busy.run(publish)).toEqual({
			state: "pending",
			reason: "UPDATING",
		});
		expect(await throttled.run(shift)).toEqual({
			state: "pending",
			reason: "THROTTLED",
		});
		expect(throttled.calls).toHaveLength(1);
		expect([...busy.writes, ...throttled.writes]).toEqual([]);
	});
	it("guards against unsupported weights, alias races and unconfirmed readback", async () => {
		const f = versionApi();
		expect(await f.run({ ...shift, aliasRevision: "stale" })).toEqual({
			state: "blocked",
			reason: "CONFLICT",
		});
		expect(await f.run({ ...shift, percent: 10 as 5 })).toEqual({
			state: "blocked",
			reason: "UNSUPPORTED",
		});
		expect(f.writes).toEqual([]);
		expect(await versionApi({ rejectWrite: true }).run(shift)).toEqual({
			state: "blocked",
			reason: "CONFLICT",
		});
		expect(await versionApi({ lag: true }).run(shift)).toEqual({
			state: "uncertain",
			reason: "UNKNOWN_OUTCOME",
		});
	});
});
