import { randomBytes } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	CampManagement,
	ReasonRecordSchema,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
} from "@hobo/cd-core";
import { sanitizeObservation, sanitizeReasons } from "@hobo/cd-core/reconcile";
import { describe, expect, it } from "vitest";
import { releaseDiagnostics } from "../src/index.js";
import {
	formatReleaseFreightBlockedReason,
	parseReleaseFreightAuthorMessage,
	ReleaseFreightBlockedError,
	releaseFreightLogFragment,
	releaseFreightVerdictCodesForAnnounce,
	sanitizeReleaseFreightVerdictCodes,
	validateReasonStructuredDetail,
} from "../src/release-freight-detail.js";

const ALLOWED = new Set([
	"release-probe",
	"cd-realize:hobo-release/pages-candidate",
]);

describe("parseReleaseFreightAuthorMessage", () => {
	it("rejects injected credential and scope material from legacy author strings", () => {
		const npmToken = `npm_${randomBytes(12).toString("hex")}`;
		const jwtPayload = randomBytes(16).toString("base64url");
		const jwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.${randomBytes(20).toString("base64url")}`;
		const injectedScope = [
			"cd-realize:hobo-release/pages-candidate",
			"::error::INJECTED",
			npmToken,
		].join("\n");
		expect(
			parseReleaseFreightAuthorMessage(
				`release Freight refuses ${npmToken}: scope cd-realize:hobo-release/pages-candidate is not allowed for workflow github-app credentials`,
				ALLOWED,
			),
		).toBeUndefined();
		expect(
			parseReleaseFreightAuthorMessage(
				`release Freight refuses github-app://Hobo-Labs/HoBo: scope ${jwt} is not allowed for workflow github-app credentials`,
				ALLOWED,
			),
		).toBeUndefined();
		expect(
			parseReleaseFreightAuthorMessage(
				`release Freight refuses github-app://Hobo-Labs/HoBo: scope ${injectedScope} is not allowed for workflow github-app credentials`,
				ALLOWED,
			),
		).toBeUndefined();
	});

	it("parses scope-not-allowed from pattern validation, not the allowlist", () => {
		const parsed = parseReleaseFreightAuthorMessage(
			"release Freight refuses github-app://Hobo-Labs/HoBo: scope cd-realize:hobo-release/evil is not allowed for workflow github-app credentials",
			ALLOWED,
		);
		expect(parsed).toEqual({
			credentialRef: "github-app://Hobo-Labs/HoBo",
			requestedScope: "cd-realize:hobo-release/evil",
			detailKind: "scope-not-allowed",
		});
	});
});

describe("sanitizeReasons structured release freight", () => {
	it("preserves validated structured detail and keeps free text generic", () => {
		const token = `npm_${randomBytes(10).toString("hex")}`;
		const structured = validateReasonStructuredDetail({
			credentialRef: "github-app://Hobo-Labs/HoBo",
			requestedScope: "cd-realize:hobo-release/pages-candidate",
			detailKind: "scope-not-allowed",
		});
		expect(structured).toBeDefined();
		const [reason] = sanitizeReasons(
			[
				create(ReasonRecordSchema, {
					code: "realize-failed",
					message: `leaked ${token}`,
					remediation: "x",
					subject: "camp",
					structured,
				}),
			],
			"camp",
			"realizer",
			releaseDiagnostics,
		);
		expect(reason?.message).toBe("The realizer reported a condition.");
		expect(reason?.structured).toEqual(structured);
		expect(JSON.stringify(reason)).not.toContain(token);
		expect(
			formatReleaseFreightBlockedReason("realize-failed", reason?.structured),
		).toBe(
			"realize-failed: credential=github-app://Hobo-Labs/HoBo scope=cd-realize:hobo-release/pages-candidate scope-not-allowed",
		);
	});
});

describe("sanitizeObservation release freight structured verdict", () => {
	it("preserves typed fields for operator formatting after reconcile sanitization", () => {
		const structured = new ReleaseFreightBlockedError(
			"scope-not-allowed",
			"github-app://Hobo-Labs/HoBo",
			"cd-realize:hobo-release/pages-candidate",
		).toStructuredDetail();
		const observation = sanitizeObservation({
			diagnostics: releaseDiagnostics,
			observation: create(ReconcileObservationRecordSchema, {
				status: ReconcileStatus.BLOCKED,
				reasons: [
					create(ReasonRecordSchema, {
						code: "realize-failed",
						message: `leaked ${structured.requestedScope}`,
						remediation: "x",
						subject: "hobo-release/pages-candidate",
						structured,
					}),
				],
			}),
			campId: "hobo-release/pages-candidate",
			reconcilerId: "conductor:test",
			fence: 1n,
			nowMs: 0,
			observeFields: [],
			management: CampManagement.MANAGED,
		});
		expect(
			formatReleaseFreightBlockedReason(
				observation.reasons[0]?.code,
				observation.reasons[0]?.structured,
			),
		).toBe(
			"realize-failed: credential=github-app://Hobo-Labs/HoBo scope=cd-realize:hobo-release/pages-candidate scope-not-allowed",
		);
		expect(JSON.stringify(observation)).not.toContain("npm_");
	});
});

describe("releaseFreightVerdictCodesForAnnounce", () => {
	it("recovers resolver codes dropped by lowercase-only filtering", () => {
		expect(
			releaseFreightVerdictCodesForAnnounce([], "RESOLVER_PROVIDER_REJECTED"),
		).toEqual(["RESOLVER_PROVIDER_REJECTED"]);
	});
});

describe("sanitizeReleaseFreightVerdictCodes", () => {
	it("strips invalid and injected code material", () => {
		expect(
			sanitizeReleaseFreightVerdictCodes([
				"realize-failed",
				"npm-provenance-bundle-missing",
				"RESOLVER_PROVIDER_REJECTED",
				"INJECTED\n::error::",
				"",
				"Uppercase",
			]),
		).toEqual([
			"realize-failed",
			"npm-provenance-bundle-missing",
			"RESOLVER_PROVIDER_REJECTED",
		]);
	});
});

describe("formatReleaseFreightBlockedReason for github pages", () => {
	it("prints provider, pages-reason, scope, and credential", () => {
		const detail = validateReasonStructuredDetail({
			credentialRef: "github-app://Hobo-Labs/HoBo",
			requestedScope: "cd-realize:hobo-release/pages-candidate",
			detailKind: "github-permission-missing",
		});
		expect(
			formatReleaseFreightBlockedReason("RESOLVER_PROVIDER_REJECTED", detail),
		).toBe(
			"RESOLVER_PROVIDER_REJECTED: provider=github pages-reason=github-permission-missing scope=cd-realize:hobo-release/pages-candidate credential=github-app://Hobo-Labs/HoBo",
		);
	});
});

describe("releaseFreightLogFragment", () => {
	it("drops sensitive promotion and error material", () => {
		const jwtPayload = randomBytes(12).toString("base64url");
		const jwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.${randomBytes(18).toString("base64url")}`;
		expect(releaseFreightLogFragment(`promotion refused bearer ${jwt}`)).toBe(
			"",
		);
		expect(
			releaseFreightLogFragment(
				`release promotion refused: registry bearer ghp_${"a".repeat(36)}`,
			),
		).toBe("");
	});

	it("drops runtime-generated synthetic secrets Muse probed", () => {
		const opaque = randomBytes(20).toString("hex");
		const cases = [
			`registry refused Bearer ${opaque}`,
			`Authorization: Basic ${Buffer.from(`user:${opaque}`).toString("base64")}`,
			`postgres://user:${opaque}@db.example:5432/app`,
			`api_key=${opaque}`,
			`prefix sk_${opaque}`,
			`prefix xoxb-${opaque}`,
		];
		for (const line of cases) {
			expect(releaseFreightLogFragment(line)).toBe("");
		}
	});

	it("formats repository-mismatch without stripping owner:// scopes", () => {
		const detail = validateReasonStructuredDetail({
			credentialRef: "github-app://Hobo-Labs/HoBo",
			requestedScope: "owner://NPM_TOKEN",
			detailKind: "repository-mismatch",
		});
		expect(detail).toBeDefined();
		expect(formatReleaseFreightBlockedReason("realize-failed", detail)).toBe(
			"realize-failed: credential=github-app://Hobo-Labs/HoBo expected-repository=owner://NPM_TOKEN repository-mismatch",
		);
	});
});
