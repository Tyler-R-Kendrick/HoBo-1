import { createHash } from "node:crypto";
import type { HttpTransport } from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { isJsonObject, isJsonString } from "@hobo/core/json-value";
import { type AwsResolverOptions, clockOf, send } from "./resolvers.js";
import { guardedAwsTransport, parseAwsRegion } from "./transport.js";

export type LambdaReleaseTarget = Readonly<{
	account: string;
	region: string;
	name: string;
	alias: string;
	ownershipRef: string;
	credentialRef: string;
	executionRoleArn: string;
	architecture: "arm64" | "x86_64";
	memoryMb: number;
	timeoutSeconds: number;
	reservedConcurrency: number;
	estimatedCostMinor: number;
	costCeilingMinor: number;
	currency: string;
}>;

type Zip = Readonly<{
	kind: "zip";
	digest: string;
	runtime: string;
	handler: string;
}>;
type Image = Readonly<{ kind: "image"; digest: string; imageUri: string }>;
export type LambdaReleaseArtifact = Zip | Image;
type Weight = 5 | 25;
type Route = Readonly<{
	version: string;
	split?: Readonly<{ version: string; percent: Weight }>;
}>;
export type LambdaAliasSnapshot = Route & Readonly<{ revision: string }>;
type Version = Readonly<{ version: string; artifact: LambdaReleaseArtifact }>;
type Publish = Readonly<{
	action: "publish" | "deploy" | "reconcile";
	revision: string;
	operationId: string;
	artifact: LambdaReleaseArtifact;
}>;
export type LambdaReleaseStep =
	| (Version & Readonly<{ action: "inspect" | "adopt" }>)
	| (Readonly<{ revision: string }> &
			(
				| { action: "upload"; artifact: Zip; bytes: Uint8Array }
				| { action: "stage"; artifact: Image; bytes?: never }
			))
	| Publish
	| (Version &
			Readonly<{
				action: "shift";
				aliasRevision: string;
				percent: Weight | 100;
			}>)
	| (Version &
			Readonly<{
				action: "restore";
				aliasRevision: string;
				split?: Version & { percent: Weight };
			}>);
type Reason =
	| "WRONG_TARGET"
	| "INCOMPATIBLE"
	| "OVER_BUDGET"
	| "CONFLICT"
	| "INTEGRITY_MISMATCH"
	| "UNSUPPORTED"
	| "INSUFFICIENT_EVIDENCE"
	| "ZIP_SIZE_LIMIT";
type Halt =
	| { state: "blocked"; reason: Reason }
	| { state: "pending"; reason: "UPDATING" | "THROTTLED" }
	| { state: "uncertain"; reason: "UNKNOWN_OUTCOME" };
export type LambdaReleaseOutcome =
	| Halt
	| { state: "succeeded"; version: string; alias: LambdaAliasSnapshot }
	| { state: "staged"; revision: string };

export function lambdaReleaseCapabilities(
	target: LambdaReleaseTarget,
	artifact: LambdaReleaseArtifact,
	approvalScope: string,
) {
	try {
		checkTarget(target, parseAwsRegion(target.region));
		checkArtifact(target, artifact);
		requireValue(!!approvalScope.trim(), "INCOMPATIBLE");
	} catch {
		return [];
	}
	const common = ["inspect", "adopt", "shift", "restore"] as const;
	const actions =
		artifact.kind === "zip"
			? ([...common, "upload", "publish"] as const)
			: ([...common, "stage", "deploy"] as const);
	return actions.map(
		(operation) =>
			({
				operation,
				type: artifact.kind === "zip" ? "lambda" : "oci",
				subject: "content",
				mediaType:
					artifact.kind === "zip"
						? "application/zip"
						: "application/vnd.oci.image.manifest.v1+json",
				os: "linux",
				arch: target.architecture === "x86_64" ? "x64" : "arm64",
				runtime: artifact.kind === "zip" ? artifact.runtime : "linux",
				approvalScope,
				unit: "requests",
				percentages: operation === "shift" ? [5, 25, 100] : [100],
				assurance: "identical-bytes",
				recovery: "restore",
			}) as const,
	);
}

class Stop extends Error {
	constructor(readonly result: Halt) {
		super(result.reason);
	}
}
function requireValue(
	ok: boolean,
	reason: Reason = "INSUFFICIENT_EVIDENCE",
): asserts ok {
	if (!ok) throw new Stop({ state: "blocked", reason });
}
function uncertain(): never {
	throw new Stop({ state: "uncertain", reason: "UNKNOWN_OUTCOME" });
}
const digest = /^sha256:[a-f0-9]{64}$/u;
function isVersion(value: JsonValue | undefined): value is string {
	return isJsonString(value) && /^[1-9][0-9]{0,18}$/u.test(value);
}
function isRevision(value: JsonValue | undefined): value is string {
	return isJsonString(value) && /^[0-9A-Za-z-]{1,128}$/u.test(value);
}
function range(n: number, min: number, max: number) {
	return Number.isSafeInteger(n) && n >= min && n <= max;
}

function checkTarget(t: LambdaReleaseTarget, region: string) {
	const partition = region.startsWith("us-gov-") ? "aws-us-gov" : "aws";
	requireValue(
		t.region === region &&
			/^[0-9]{12}$/u.test(t.account) &&
			/^[a-zA-Z0-9_-]{1,64}$/u.test(t.name) &&
			/^(?![0-9]+$)[a-zA-Z0-9_-]{1,128}$/u.test(t.alias) &&
			digest.test(t.ownershipRef) &&
			/^owner:\/\/[a-zA-Z0-9_-]{1,128}$/u.test(t.credentialRef) &&
			t.executionRoleArn.startsWith(
				`arn:${partition}:iam::${t.account}:role/`,
			) &&
			/^arn:[a-z-]+:iam::[0-9]{12}:role\/[\w+=,.@/-]{1,512}$/u.test(
				t.executionRoleArn,
			),
		"WRONG_TARGET",
	);
	requireValue(
		(t.architecture === "arm64" || t.architecture === "x86_64") &&
			range(t.memoryMb, 128, 10240) &&
			range(t.timeoutSeconds, 1, 900) &&
			range(t.reservedConcurrency, 1, 100000),
		"INCOMPATIBLE",
	);
	requireValue(
		/^[A-Z]{3}$/u.test(t.currency) &&
			range(t.estimatedCostMinor, 0, t.costCeilingMinor) &&
			Number.isSafeInteger(t.costCeilingMinor),
		"OVER_BUDGET",
	);
	return `arn:${partition}:lambda:${region}:${t.account}:function:${t.name}`;
}
function checkArtifact(t: LambdaReleaseTarget, a: LambdaReleaseArtifact) {
	requireValue(digest.test(a.digest), "INTEGRITY_MISMATCH");
	if (a.kind === "zip") {
		requireValue(
			isJsonString(a.runtime) &&
				/^[a-z0-9.]{1,32}$/u.test(a.runtime) &&
				isJsonString(a.handler) &&
				/^[\w.$:/-]{1,128}$/u.test(a.handler),
			"INCOMPATIBLE",
		);
		return;
	}
	requireValue(
		a.kind === "image" &&
			a.imageUri.startsWith(
				`${t.account}.dkr.ecr.${t.region}.amazonaws.com/`,
			) &&
			/^[^/]+\/[a-z0-9]+(?:[._/-][a-z0-9]+)*@sha256:[a-f0-9]{64}$/u.test(
				a.imageUri,
			) &&
			a.imageUri.endsWith(`@${a.digest}`),
		"WRONG_TARGET",
	);
}

type Request = (
	method: "GET" | "PUT" | "POST",
	suffix: string,
	body?: JsonObject,
) => Promise<JsonObject>;
function verifiedConfiguration(
	t: LambdaReleaseTarget,
	arn: string,
	body: JsonObject,
	version?: string,
) {
	const c = body.Configuration;
	requireValue(
		isJsonObject(c) &&
			c.FunctionArn === (version ? `${arn}:${version}` : arn) &&
			c.FunctionName === t.name &&
			(!version || c.Version === version),
		"WRONG_TARGET",
	);
	if (!version) {
		requireValue(
			isJsonObject(body.Tags) && body.Tags["hobo:owner"] === t.ownershipRef,
			"WRONG_TARGET",
		);
		requireValue(
			isJsonObject(body.Concurrency) &&
				body.Concurrency.ReservedConcurrentExecutions === t.reservedConcurrency,
			"INCOMPATIBLE",
		);
	}
	if (c.State === "Pending" || c.LastUpdateStatus === "InProgress")
		throw new Stop({ state: "pending", reason: "UPDATING" });
	requireValue(
		c.State === "Active" &&
			(!version
				? c.LastUpdateStatus === "Successful"
				: c.LastUpdateStatus === undefined ||
					c.LastUpdateStatus === "Successful"),
	);
	requireValue(
		c.Role === t.executionRoleArn &&
			c.Timeout === t.timeoutSeconds &&
			c.MemorySize === t.memoryMb &&
			Array.isArray(c.Architectures) &&
			c.Architectures.length === 1 &&
			c.Architectures[0] === t.architecture,
		"INCOMPATIBLE",
	);
	return c;
}

function matches(body: JsonObject, c: JsonObject, a: LambdaReleaseArtifact) {
	if (a.kind === "zip") {
		requireValue(
			c.PackageType === "Zip" &&
				c.Runtime === a.runtime &&
				c.Handler === a.handler,
			"INCOMPATIBLE",
		);
		return (
			c.CodeSha256 === Buffer.from(a.digest.slice(7), "hex").toString("base64")
		);
	}
	requireValue(c.PackageType === "Image", "INCOMPATIBLE");
	return isJsonObject(body.Code) && body.Code.ResolvedImageUri === a.imageUri;
}
function deadLetter(c: JsonObject) {
	if (c.DeadLetterConfig === undefined) return "";
	requireValue(
		isJsonObject(c.DeadLetterConfig) &&
			(c.DeadLetterConfig.TargetArn === undefined ||
				isJsonString(c.DeadLetterConfig.TargetArn)),
		"INCOMPATIBLE",
	);
	return c.DeadLetterConfig.TargetArn ?? "";
}

function aliasSnapshot(
	a: JsonObject,
	arn: string,
	alias: string,
): LambdaAliasSnapshot {
	requireValue(
		a.AliasArn === `${arn}:${alias}` &&
			a.Name === alias &&
			isVersion(a.FunctionVersion) &&
			isRevision(a.RevisionId),
		"WRONG_TARGET",
	);
	const base = { version: a.FunctionVersion, revision: a.RevisionId };
	if (a.RoutingConfig === undefined) return base;
	requireValue(isJsonObject(a.RoutingConfig));
	const weights = a.RoutingConfig.AdditionalVersionWeights;
	if (weights === undefined) return base;
	requireValue(isJsonObject(weights));
	const entries = Object.entries(weights);
	const first = entries[0];
	if (!first) return base;
	const [version, weight] = first;
	requireValue(
		entries.length === 1 &&
			isVersion(version) &&
			version !== base.version &&
			(weight === 0.05 || weight === 0.25),
		"UNSUPPORTED",
	);
	return { ...base, split: { version, percent: weight === 0.05 ? 5 : 25 } };
}

async function findPublished(request: Request, operationId: string) {
	let suffix = "/versions?MaxItems=50";
	for (let page = 0; page < 4; page++) {
		const result = await request("GET", suffix);
		requireValue(Array.isArray(result.Versions));
		for (const item of result.Versions) {
			requireValue(isJsonObject(item));
			if (item.Description === `hobo:${operationId}` && isVersion(item.Version))
				return item.Version;
		}
		if (result.NextMarker === undefined) return;
		requireValue(
			isJsonString(result.NextMarker) &&
				result.NextMarker.length > 0 &&
				result.NextMarker.length <= 1024,
		);
		suffix = `/versions?Marker=${encodeURIComponent(result.NextMarker)}&MaxItems=50`;
	}
	uncertain();
}

type Options = AwsResolverOptions & { transport: HttpTransport };

async function client(t: LambdaReleaseTarget, o: Options): Promise<Request> {
	const context = {
		region: t.region,
		nowMs: clockOf(o.nowMs),
		transport: guardedAwsTransport(o.transport, t.region),
		credentials: await o.resolveCredential(t.credentialRef),
	};
	return async (method, suffix, body) => {
		const response = await send(context, {
			method,
			service: "lambda",
			path: `/2015-03-31/functions/${t.name}${suffix}`,
			...(body
				? {
						body: JSON.stringify(body),
						headers: { "content-type": "application/json" },
					}
				: undefined),
		});
		if (response.status === 429)
			throw new Stop({ state: "pending", reason: "THROTTLED" });
		if (response.status >= 500) uncertain();
		requireValue(
			response.status >= 200 && response.status < 300,
			response.status === 409 || response.status === 412
				? "CONFLICT"
				: "WRONG_TARGET",
		);
		return parseJsonObject(response.body);
	};
}

function uploadCode(
	step: Extract<LambdaReleaseStep, { action: "upload" | "stage" }>,
) {
	if (step.artifact.kind === "image")
		return { ImageUri: step.artifact.imageUri };
	const bytes = step.bytes;
	requireValue(
		bytes instanceof Uint8Array && range(bytes.byteLength, 1, 50 * 1024 * 1024),
		"ZIP_SIZE_LIMIT",
	);
	const copy = Buffer.from(bytes);
	requireValue(
		`sha256:${createHash("sha256").update(copy).digest("hex")}` ===
			step.artifact.digest,
		"INTEGRITY_MISMATCH",
	);
	return { ZipFile: copy.toString("base64") };
}

async function resolveVersion(
	request: Request,
	step: Publish,
	c: JsonObject,
	body: JsonObject,
) {
	requireValue(
		digest.test(step.operationId) && isRevision(step.revision),
		"INCOMPATIBLE",
	);
	const existing = await findPublished(request, step.operationId);
	if (existing) return existing;
	if (step.action === "reconcile") uncertain();
	requireValue(c.RevisionId === step.revision, "CONFLICT");
	requireValue(matches(body, c, step.artifact), "INTEGRITY_MISMATCH");
	requireValue(
		isJsonString(c.CodeSha256) && /^[A-Za-z0-9+/]{43}=$/u.test(c.CodeSha256),
	);
	try {
		const result = await request("POST", "/versions", {
			RevisionId: step.revision,
			CodeSha256: c.CodeSha256,
			Description: `hobo:${step.operationId}`,
		});
		if (isVersion(result.Version)) return result.Version;
	} catch (error) {
		if (error instanceof Stop && error.result.state !== "uncertain")
			throw error;
	}
	try {
		const found = await findPublished(request, step.operationId);
		if (found) return found;
	} catch {
		uncertain();
	}
	uncertain();
}

export async function executeLambdaRelease(
	t: LambdaReleaseTarget,
	step: LambdaReleaseStep,
	options: Options,
): Promise<LambdaReleaseOutcome> {
	try {
		const arn = checkTarget(t, parseAwsRegion(options.region));
		checkArtifact(t, step.artifact);
		switch (step.action) {
			case "upload":
			case "publish":
				requireValue(step.artifact.kind === "zip", "INCOMPATIBLE");
				break;
			case "stage":
			case "deploy":
				requireValue(step.artifact.kind === "image", "INCOMPATIBLE");
				break;
			case "reconcile":
				break;
			case "inspect":
			case "adopt":
			case "shift":
			case "restore":
				requireValue(isVersion(step.version), "WRONG_TARGET");
				break;
			default:
				throw new Stop({ state: "blocked", reason: "UNSUPPORTED" });
		}
		const code =
			step.action === "upload" || step.action === "stage"
				? uploadCode(step)
				: undefined;
		const request = await client(t, options);
		const latest = await request("GET", "");
		const current = verifiedConfiguration(t, arn, latest);
		if (step.action === "upload" || step.action === "stage") {
			if (matches(latest, current, step.artifact)) {
				requireValue(isRevision(current.RevisionId));
				return { state: "staged", revision: current.RevisionId };
			}
			requireValue(
				isRevision(step.revision) && step.revision === current.RevisionId,
				"CONFLICT",
			);
			await request("PUT", "/code", {
				...code,
				RevisionId: step.revision,
				Publish: false,
			});
			const result = await request("GET", "");
			const c = verifiedConfiguration(t, arn, result);
			requireValue(matches(result, c, step.artifact), "INTEGRITY_MISMATCH");
			requireValue(isRevision(c.RevisionId));
			return { state: "staged", revision: c.RevisionId };
		}
		const aliasPath = `/aliases/${t.alias}`;
		const readAlias = async () =>
			aliasSnapshot(await request("GET", aliasPath), arn, t.alias);
		const readVersion = async (
			version: string,
			artifact?: LambdaReleaseArtifact,
		) => {
			requireValue(isVersion(version), "WRONG_TARGET");
			const body = await request("GET", `?Qualifier=${version}`);
			const c = verifiedConfiguration(t, arn, body, version);
			if (artifact)
				requireValue(matches(body, c, artifact), "INTEGRITY_MISMATCH");
			return c;
		};
		const version =
			step.action === "publish" ||
			step.action === "deploy" ||
			step.action === "reconcile"
				? await resolveVersion(request, step, current, latest)
				: "version" in step
					? step.version
					: "";
		const candidate = await readVersion(version, step.artifact);
		if ("operationId" in step)
			requireValue(
				candidate.Description === `hobo:${step.operationId}`,
				"CONFLICT",
			);
		const alias = await readAlias();
		if (
			step.action === "publish" ||
			step.action === "deploy" ||
			step.action === "reconcile" ||
			step.action === "adopt" ||
			step.action === "inspect"
		)
			return { state: "succeeded", version, alias };
		requireValue(
			step.action === "shift" || step.action === "restore",
			"UNSUPPORTED",
		);
		requireValue(step.aliasRevision === alias.revision, "CONFLICT");
		let route: Route = { version };
		if (step.action === "shift") {
			requireValue(
				step.percent === 5 || step.percent === 25 || step.percent === 100,
				"UNSUPPORTED",
			);
			requireValue(!alias.split || alias.split.version === version, "CONFLICT");
			if (step.percent !== 100) {
				requireValue(alias.version !== version, "INCOMPATIBLE");
				const primary = await readVersion(alias.version);
				requireValue(
					deadLetter(primary) === deadLetter(candidate),
					"INCOMPATIBLE",
				);
				route = {
					version: alias.version,
					split: { version, percent: step.percent },
				};
			}
		} else if (step.split) {
			const split = step.split;
			requireValue(
				(split.percent === 5 || split.percent === 25) &&
					split.version !== version,
				"UNSUPPORTED",
			);
			checkArtifact(t, split.artifact);
			const secondary = await readVersion(split.version, split.artifact);
			requireValue(
				deadLetter(secondary) === deadLetter(candidate),
				"INCOMPATIBLE",
			);
			route = {
				version,
				split: { version: split.version, percent: split.percent },
			};
		}
		const same = (a: LambdaAliasSnapshot) =>
			a.version === route.version &&
			a.split?.version === route.split?.version &&
			a.split?.percent === route.split?.percent;
		if (same(alias)) return { state: "succeeded", version, alias };
		await request("PUT", aliasPath, {
			RevisionId: step.aliasRevision,
			FunctionVersion: route.version,
			RoutingConfig: {
				AdditionalVersionWeights: route.split
					? { [route.split.version]: route.split.percent / 100 }
					: {},
			},
		});
		const observed = await readAlias();
		if (!same(observed) || observed.revision === alias.revision) uncertain();
		return { state: "succeeded", version, alias: observed };
	} catch (error) {
		if (error instanceof Stop) return error.result;
		return { state: "uncertain", reason: "UNKNOWN_OUTCOME" };
	}
}
