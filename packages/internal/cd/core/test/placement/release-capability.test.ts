import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { ReleaseMemberRecordSchema } from "../../src/_generated/cd_pb.js";
import {
	evaluateReleaseCapability,
	RELEASE_CAPABILITY_CONFORMANCE,
	type ReleaseCapability,
	type ReleaseCapabilityProbe,
	type ReleaseCapabilityRequest,
} from "../../src/placement/index.js";
import { context, T0, TENANT } from "../../src/testing/artifacts.js";

const target = {
	app: "checkout",
	campId: "east/shop",
	provider: "host",
	account: "team-A",
	project: "shop",
	resourceId: "store",
	environment: "production",
};
const revision = {
	provider: target.provider,
	account: target.account,
	project: target.project,
	id: "dpl_A",
};
const common = {
	os: "portable",
	arch: "universal",
	approvalScope: "release.public",
	unit: "requests",
	percentages: [100],
} as const;
const staticSite = {
	...common,
	type: "static",
	subject: "content",
	operation: "publish",
	mediaType: "application/zip",
	runtime: "static",
	assurance: "identical-bytes",
	recovery: "restore",
} as const satisfies ReleaseCapability;
const cases = [
	staticSite,
	{
		...staticSite,
		type: "desktop",
		operation: "install",
		os: "darwin",
		arch: "arm64",
		mediaType: "application/vnd.apple.installer+xml",
		runtime: "macos-15",
		unit: "devices",
		recovery: "corrective-release",
	},
	{
		...staticSite,
		type: "oci",
		operation: "deploy",
		os: "linux",
		arch: "x64",
		mediaType: "application/vnd.oci.image.manifest.v1+json",
		runtime: "linux",
		percentages: [5, 25, 100],
		recovery: "shift-back",
	},
	{
		...staticSite,
		type: "expo",
		subject: "revision",
		operation: "promote",
		os: "ios",
		arch: "arm64",
		mediaType: "application/expo+json",
		runtime: "ios-1",
		unit: "users",
		assurance: "provider-revision",
		recovery: "halt",
	},
	{
		...staticSite,
		type: "staged",
		subject: "revision",
		operation: "promote",
		mediaType: "application/vnd.vercel.deployment",
		runtime: "vercel",
		assurance: "provider-revision",
		recovery: "unavailable",
	},
] as const satisfies readonly ReleaseCapability[];
function requestFor(action: ReleaseCapability): ReleaseCapabilityRequest {
	const member = create(ReleaseMemberRecordSchema, {
		key: "web",
		type: action.type,
		os: action.os,
		arch: action.arch,
		entry: action.subject === "content" ? "site/index.html" : "",
		subject:
			action.subject === "content"
				? { case: "content", value: `sha256:${"a".repeat(64)}` }
				: { case: "revision", value: revision },
	});
	return {
		target,
		member,
		operation: action.operation,
		runtime: action.runtime,
		mediaType: action.mediaType,
		approvalScope: action.approvalScope,
		exposure: { unit: action.unit, percent: 100 },
		assurance:
			action.assurance === "identical-bytes"
				? "identical-bytes"
				: "provider-revision",
		recovery: action.recovery,
	};
}
const request = requestFor(staticSite);
const probe: ReleaseCapabilityProbe = {
	target,
	tenant: TENANT,
	observedAt: T0,
	expiresAt: T0 + 1,
	revision: "probe-v1",
	actions: [staticSite],
};

describe("release capabilities", () => {
	it("admits only a complete action match and preserves its inverse", () => {
		for (const action of cases) {
			const input = requestFor(action);
			const snapshot = structuredClone(input);
			const capabilities = structuredClone(cases);
			for (const other of cases) {
				const result = evaluateReleaseCapability(
					input,
					{ ...probe, actions: [other] },
					context(),
				);
				if (other === action)
					expect(result).toMatchObject({
						state: "eligible",
						recovery: action.recovery,
						capabilityRevision: probe.revision,
					});
				else expect(result.state).toBe("blocked");
			}
			expect(input).toEqual(snapshot);
			expect(cases).toEqual(capabilities);
		}
	});
	it("matches every target field against authenticated scope and provider ownership", () => {
		for (const field of Object.keys(target)) {
			const other = { ...target, [field]: "other" };
			expect(
				evaluateReleaseCapability(
					{ ...request, target: other },
					probe,
					context(),
				),
			).toMatchObject({ state: "blocked", reason: "WRONG_TARGET" });
		}
		const staged = requestFor(cases[4]);
		for (const field of ["account", "provider", "project"]) {
			const other = { ...target, [field]: "other" };
			expect(
				evaluateReleaseCapability(
					{ ...staged, target: other },
					{ ...probe, target: other, actions: cases },
					context(),
				).reason,
			).toBe("WRONG_TARGET");
		}
		expect(
			evaluateReleaseCapability(
				request,
				{ ...probe, tenant: "south" },
				context(),
			).reason,
		).toBe("WRONG_TARGET");
	});
	it("refuses independent trait changes and cannot combine traits from separate rows", () => {
		const changes: readonly Partial<ReleaseCapability>[] = [
			{ subject: "revision" },
			{ type: "native" },
			{ os: "win32" },
			{ arch: "x64" },
			{ runtime: "node" },
			{ operation: "adopt" },
			{ mediaType: "text/html" },
			{ approvalScope: "release.test" },
			{ unit: "devices" },
			{ percentages: [5] },
			{ recovery: "halt" },
			{ assurance: "provider-revision" },
			{ assurance: "rebuild" },
		];
		for (const change of changes) {
			const result = evaluateReleaseCapability(
				request,
				{ ...probe, actions: [{ ...staticSite, ...change }] },
				context(),
			);
			expect(result.state).toBe("blocked");
			expect(result.remediation.length).toBeGreaterThan(0);
		}
		expect(
			evaluateReleaseCapability(
				request,
				{
					...probe,
					actions: changes.map((change) => ({ ...staticSite, ...change })),
				},
				context(),
			).state,
		).toBe("blocked");
		expect(
			evaluateReleaseCapability(
				request,
				{ ...probe, actions: [{ ...staticSite, assurance: "rebuild" }] },
				context(),
			).reason,
		).toBe("BUILD_REQUIRED");
	});
	it("holds stale, absent and incomplete evidence and denies unknown operations", () => {
		for (const invalid of [
			undefined,
			{ ...probe, revision: "" },
			{ ...probe, expiresAt: T0 },
			{ ...probe, observedAt: T0 + 1 },
			{ ...probe, expiresAt: Number.NaN },
			{ ...probe, actions: [{ ...staticSite, assurance: "unknown" as const }] },
		]) {
			expect(
				evaluateReleaseCapability(request, invalid, context()),
			).toMatchObject({ state: "unknown", reason: "INSUFFICIENT_EVIDENCE" });
		}
		expect(
			evaluateReleaseCapability({ ...request, runtime: "" }, probe, context())
				.state,
		).toBe("blocked");
		expect(
			evaluateReleaseCapability(
				{ ...request, operation: "run-build" },
				probe,
				context(),
			).reason,
		).toBe("UNSUPPORTED");
	});
	it("never upgrades a provider pointer to identical bytes or a canary to a full switch", () => {
		const staged = requestFor(cases[4]);
		expect(
			evaluateReleaseCapability(
				{ ...staged, assurance: "identical-bytes" },
				{ ...probe, actions: cases },
				context(),
			).state,
		).toBe("blocked");
		const canary = {
			...request,
			exposure: { ...request.exposure, percent: 5 },
		};
		expect(evaluateReleaseCapability(canary, probe, context()).reason).toBe(
			"UNSUPPORTED",
		);
		expect(
			evaluateReleaseCapability(
				canary,
				{ ...probe, actions: [{ ...staticSite, percentages: [5, 100] }] },
				context(),
			).state,
		).toBe("eligible");
	});

	it("rejects an impossible operation even when both caller and adapter offer it", () => {
		const hostile = { ...staticSite, operation: "install" } as const;
		expect(RELEASE_CAPABILITY_CONFORMANCE.static).not.toContain(
			hostile.operation,
		);
		expect(
			evaluateReleaseCapability(
				requestFor(hostile),
				{ ...probe, actions: [hostile] },
				context(),
			).reason,
		).toBe("UNSUPPORTED");
		expect(
			evaluateReleaseCapability(
				request,
				{
					...probe,
					actions: [staticSite, { ...staticSite, assurance: "rebuild" }],
				},
				context(),
			).reason,
		).toBe("BUILD_REQUIRED");
	});
	it("will not treat missing approval scope, mutable content or unknown shares as ready", () => {
		const unsigned = { ...request, approvalScope: "" };
		expect(
			evaluateReleaseCapability(
				unsigned,
				{ ...probe, actions: [{ ...staticSite, approvalScope: "" }] },
				context(),
			).reason,
		).toBe("APPROVAL_REQUIRED");
		const other = structuredClone(request.member);
		other.subject = { case: "content", value: "latest" };
		expect(
			evaluateReleaseCapability({ ...request, member: other }, probe, context())
				.reason,
		).toBe("INCOMPATIBLE");
		for (const percent of [-1, 0, 101, Number.NaN, Number.POSITIVE_INFINITY]) {
			const exposed = {
				...request,
				exposure: { ...request.exposure, percent },
			};
			expect(
				evaluateReleaseCapability(
					exposed,
					{ ...probe, actions: [{ ...staticSite, percentages: [percent] }] },
					context(),
				).reason,
			).toBe("UNSUPPORTED");
		}
		const opaque = {
			...staticSite,
			unit: "unknown",
			percentages: [5],
		} as const;
		expect(
			evaluateReleaseCapability(
				{ ...request, exposure: { unit: "unknown", percent: 5 } },
				{ ...probe, actions: [opaque] },
				context(),
			).reason,
		).toBe("UNSUPPORTED");
	});
	it("evaluates only data and never calls executable fields on adapter or member", () => {
		let writes = 0;
		const apply = () => {
			writes++;
		};
		const descriptor = { ...staticSite, apply };
		const member = Object.assign(structuredClone(request.member), { apply });
		expect(
			evaluateReleaseCapability(
				{ ...request, member },
				{ ...probe, actions: [descriptor] },
				context(),
			).state,
		).toBe("eligible");
		expect(writes).toBe(0);
	});
});
