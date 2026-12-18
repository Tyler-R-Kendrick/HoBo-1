import { describe, expect, it } from "vitest";

import {
	capabilityMatrixDigest,
	EMPTY_BUCKETS,
	generateCapabilityMatrix,
	renderCapabilityMatrixMarkdown,
} from "../src/index.js";
import {
	DAY,
	DEFINITIONS,
	definition,
	matrixInput,
	NEON,
	NOW,
	TEST_REQUIREMENT,
} from "./fixtures.js";

describe("determinism", () => {
	it("produces an identical digest for the same input twice", () => {
		const first = generateCapabilityMatrix(matrixInput());
		const second = generateCapabilityMatrix(matrixInput());
		expect(first.digest).toBe(second.digest);
		expect(first.digest).toMatch(/^sha256:[0-9a-f]{64}$/u);
	});

	it("produces identical markdown for the same input twice", () => {
		const first = renderCapabilityMatrixMarkdown(
			generateCapabilityMatrix(matrixInput()),
		);
		const second = renderCapabilityMatrixMarkdown(
			generateCapabilityMatrix(matrixInput()),
		);
		expect(first).toBe(second);
		expect(first.endsWith("\n")).toBe(true);
	});

	it("is independent of the order definitions were registered in", () => {
		const forwards = generateCapabilityMatrix(matrixInput());
		const backwards = generateCapabilityMatrix(
			matrixInput({ definitions: [...DEFINITIONS].reverse() }),
		);
		expect(backwards.digest).toBe(forwards.digest);
		expect(renderCapabilityMatrixMarkdown(backwards)).toBe(
			renderCapabilityMatrixMarkdown(forwards),
		);
	});

	it("changes the digest when coverage changes", () => {
		const today = generateCapabilityMatrix(matrixInput());
		const later = generateCapabilityMatrix(
			matrixInput({ nowMs: NOW + 3 * DAY }),
		);
		expect(later.digest).not.toBe(today.digest);
	});

	it("prints only the instant it was given, and no other clock", () => {
		const markdown = renderCapabilityMatrixMarkdown(
			generateCapabilityMatrix(matrixInput()),
		);
		expect(markdown).toContain(`\`${NOW}\``);
		expect(markdown).not.toMatch(/\d{4}-\d{2}-\d{2}T/u);
	});

	it("renders the buckets separately and labels what is held back", () => {
		const markdown = renderCapabilityMatrixMarkdown(
			generateCapabilityMatrix(matrixInput({ nowMs: NOW + 3 * DAY })),
		);
		expect(markdown).toContain("| primitive \\ runtime | wasm | oci |");
		expect(markdown).toContain("### data/paas");
		expect(markdown).toContain("- native: neon.claimable-postgres/v1");
		expect(markdown).toContain("- bridge: hyperdrive.postgres-bridge/v1");
		expect(markdown).toContain(
			"held back: upstash.temporary-redis/v1 (native)",
		);
	});

	it("reports a provider's eligible and held definitions once without counting duplicate claims", () => {
		const postgres = {
			providerId: NEON.providerId,
			implementsProfiles: NEON.semantics?.implementsProfiles ?? [],
			runtimeModels: ["paas", "paas"] as const,
		};
		const definitions = [
			definition({ ...postgres, id: NEON.id }),
			definition({ ...postgres, id: "neon.pending-postgres/v1" }),
		];
		const matrix = generateCapabilityMatrix(matrixInput({ definitions }));
		const original = structuredClone(matrix);
		const report = renderCapabilityMatrixMarkdown(matrix);
		expect(renderCapabilityMatrixMarkdown(matrix)).toBe(report);
		expect(matrix).toEqual(original);
		expect(capabilityMatrixDigest(matrix)).toBe(original.digest);
		expect(report).toContain("covered<br>n1 p0 b0 h0 s0");
		const byProvider = report.split("## Provider eligibility")[1];
		expect(byProvider).toContain("### `neon`");
		expect(byProvider).toContain(
			"**Eligible** · data/paas · provider-native · `neon.claimable-postgres/v1`",
		);
		expect(byProvider).toContain(
			"**Held back** · data/paas · provider-native · `neon.pending-postgres/v1`",
		);
		expect(byProvider).toContain(
			"`evidence-absent` — Record signed trust evidence",
		);
		expect(byProvider?.match(/data\/paas/gu)).toHaveLength(2);
		expect(byProvider).not.toContain("data/serverless_faas");
	});

	it("groups providers in stable order and preserves the classified source of each option", () => {
		const report = renderCapabilityMatrixMarkdown(
			generateCapabilityMatrix(matrixInput()),
		);
		const byProvider = report
			.split("## Provider eligibility")[1]
			?.split("## Excluded claims")[0];
		expect(byProvider?.match(/^### .+$/gmu)).toEqual([
			"### `cloudflare`",
			"### `hobo-packs`",
			"### `hobo-substrate`",
			"### `neon`",
			"### `sponsor-partner`",
			"### `unproven`",
			"### `upstash`",
		]);
		expect(byProvider).toContain("data/wasm · bridge");
		expect(byProvider).toContain("data/oci · pack");
		expect(byProvider).toContain("kv/vm_iaas · substrate");
		expect(byProvider).toContain("bucket/serverless_faas · sponsor");
		expect(byProvider).not.toContain("ghost.queue");
	});

	it("omits a candidate missing from the cell's selectable definitions", () => {
		const matrix = generateCapabilityMatrix(
			matrixInput({ definitions: [NEON] }),
		);
		const report = renderCapabilityMatrixMarkdown({
			...matrix,
			cells: matrix.cells.map((cell) => ({
				...cell,
				buckets: EMPTY_BUCKETS,
				verdict: "uncovered",
			})),
		});
		expect(report).not.toContain("**Eligible**");
		expect(report).not.toContain(NEON.id);
	});

	it("gives a next step for every hold, including simultaneous failures", () => {
		const failed = definition({
			id: "failed.postgres/v1",
			providerId: "test",
			implementsProfiles: [
				{
					profileId: "data.postgres/v1",
					versionRange: ">=1",
					realization: "native",
					conformance: "fail",
					conformanceRef: "",
				},
			],
			runtimeModels: ["oci"],
		});
		const report = [
			{ definitions: [failed] },
			{ nowMs: NOW - 2 * DAY },
			{ nowMs: NOW + 3 * DAY },
			{
				requirement: {
					...TEST_REQUIREMENT,
					maximumEvidenceAgeMs: DAY / 2,
					allowSponsor: false,
				},
			},
		]
			.map((scenario) =>
				renderCapabilityMatrixMarkdown(
					generateCapabilityMatrix(matrixInput(scenario)),
				),
			)
			.join("\n");
		expect(report).toContain(
			"`conformance-not-passing` — Fix the implementation",
		);
		expect(report).toContain(
			"`conformance-ref-missing` — Reference the profile",
		);
		expect(report).toContain("`evidence-expired` — Renew");
		expect(report).toContain("`evidence-aged` — Rerun");
		expect(report).toContain(
			"`evidence-future-dated` — Check the evidence timestamp",
		);
		expect(report).toContain(
			"`trust-gate-failed` — Review the failed trust checks",
		);
	});

	it("keeps catalog identifiers inert and replaces raw exclusion details with actions", () => {
		const unsafe = "external\n## Injected `| [link](url) <img>\u202e";
		const matrix = generateCapabilityMatrix(matrixInput());
		const markdown = renderCapabilityMatrixMarkdown({
			...matrix,
			cells: matrix.cells.map((cell) => ({
				...cell,
				candidates: cell.candidates.map((candidate) => ({
					...candidate,
					providerId: unsafe,
					definitionId: unsafe,
					profileId: unsafe,
					conformanceRef: "restricted conformance reference",
					unavailability: candidate.unavailability.map(({ code }) => ({
						code,
						detail: "restricted evidence detail",
					})),
				})),
				buckets: {
					...cell.buckets,
					native: {
						available: cell.buckets.native.available.map(() => unsafe),
						unavailable: cell.buckets.native.unavailable.map(() => unsafe),
					},
				},
			})),
			excluded: [
				{
					definitionId: unsafe,
					profileId: unsafe,
					code: "unregistered-profile",
					detail: "restricted exclusion detail",
				},
			],
		});
		expect(markdown).toContain("external");
		expect(markdown).toContain("Register the profile");
		expect(markdown).not.toContain("restricted");
		expect(markdown).not.toMatch(/\n## Injected|\[link\]|<img>|\u202e|\x60\|/u);
	});

	it("says so plainly when nothing is registered", () => {
		const markdown = renderCapabilityMatrixMarkdown(
			generateCapabilityMatrix(matrixInput({ definitions: [] })),
		);
		expect(markdown).toContain("No definition is registered for any cell.");
		expect(markdown).toContain("uncovered");
		expect(markdown).not.toContain("## Provider eligibility");
		expect(markdown).not.toContain("**Eligible**");
	});
});
