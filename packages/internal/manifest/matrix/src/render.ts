import { BINDLE_PRIMITIVES, BINDLE_RUNTIMES } from "@hobo/manifest-profiles";

import {
	CANDIDATE_BUCKETS,
	type CandidateBucket,
	type CandidateUnavailabilityCode,
	type CapabilityMatrixCandidate,
} from "./candidate.js";
import { cellKey } from "./grid.js";
import type {
	CapabilityMatrix,
	CapabilityMatrixCell,
	MatrixExclusionCode,
} from "./matrix.js";

const BUCKET_MARKERS: readonly (readonly [CandidateBucket, string])[] = [
	["native", "n"],
	["pack", "p"],
	["bridge", "b"],
	["substrate", "h"],
	["sponsor", "s"],
];

const LEGEND = [
	"Legend: `n` provider-native · `p` HoBo pack on generic compute · `b` bridge ·",
	"`h` HoBo-operated substrate · `s` sponsor-backed fallback. Counts are of",
	"definitions selectable at the evaluation instant; definitions held back by",
	"evidence or conformance state are listed under Held back, never added in.",
].join("\n");

const EXCLUSION_ACTION = {
	"no-declared-semantics": "Declare the definition’s semantics.",
	"unregistered-profile": "Register the profile or reference an existing one.",
	"no-runtime-model": "Declare a runtime model for this definition.",
	"unknown-runtime-model": "Choose a supported Bindle runtime model.",
	"unknown-realization": "Specify a native, pack or bridge implementation.",
} satisfies Record<MatrixExclusionCode, string>;

function codeSpan(value: string): string {
	const text = value.replace(
		/[\p{C}\p{Zl}\p{Zp}`|<>[\]\\]/gu,
		(character) => `\\u{${character.codePointAt(0)?.toString(16)}}`,
	);
	return `\`${text}\``;
}

function identifier(value: string): string {
	return /^[a-z0-9]+(?:[./-][a-z0-9]+)*$/iu.test(value) &&
		!/\bwww\./iu.test(value)
		? value
		: codeSpan(value);
}

const HOLD_ACTION = {
	"evidence-absent": "Record signed trust evidence for this definition.",
	"evidence-expired": "Renew the expired evidence and verify its signature.",
	"evidence-aged":
		"Rerun the evidence checks within the required freshness window.",
	"evidence-future-dated":
		"Check the evidence timestamp and the evaluation clock, then rerun the checks.",
	"trust-gate-failed":
		"Review the failed trust checks and resolve each unmet requirement.",
	"conformance-not-passing":
		"Fix the implementation and rerun the profile’s conformance suite.",
	"conformance-ref-missing":
		"Reference the profile’s conformance suite in the definition.",
} satisfies Record<CandidateUnavailabilityCode, string>;

function providerOption(candidate: CapabilityMatrixCandidate): string {
	const status = candidate.available ? "Eligible" : "Held back";
	const source =
		candidate.bucket === "native" ? "provider-native" : candidate.bucket;
	const coordinate = cellKey(candidate.primitive, candidate.runtime);
	const option = `- **${status}** · ${coordinate} · ${source} · ${codeSpan(candidate.definitionId)} for ${codeSpan(candidate.profileId)}`;
	const codes = new Set(candidate.unavailability.map((reason) => reason.code));
	const actions = Array.from(
		codes,
		(code) => `  - \`${code}\` — ${HOLD_ACTION[code]}`,
	);
	return [option, ...actions].join("\n");
}

function providerBreakdown(cells: readonly CapabilityMatrixCell[]): string[] {
	const providers = new Map<string, Set<string>>();
	for (const cell of cells) {
		const available = new Map(
			CANDIDATE_BUCKETS.map((bucket) => [
				bucket,
				new Set(cell.buckets[bucket].available),
			]),
		);
		for (const candidate of cell.candidates) {
			if (
				candidate.available &&
				!available.get(candidate.bucket)?.has(candidate.definitionId)
			)
				continue;
			const options = providers.get(candidate.providerId) ?? new Set<string>();
			options.add(providerOption(candidate));
			providers.set(candidate.providerId, options);
		}
	}
	if (providers.size === 0) return [];
	const lines = [
		"## Provider eligibility",
		"",
		"Eligible definitions passed trust and conformance checks at the evaluation instant.",
		"This report does not verify a live deployment.",
		"",
	];
	for (const provider of [...providers.keys()].sort()) {
		lines.push(
			`### ${codeSpan(provider)}`,
			"",
			...(providers.get(provider) ?? []),
			"",
		);
	}
	return lines;
}

function availableSummary(cell: CapabilityMatrixCell): string {
	return BUCKET_MARKERS.map(
		([bucket, marker]) => `${marker}${cell.buckets[bucket].available.length}`,
	).join(" ");
}

function tableRow(cells: readonly string[]): string {
	return `| ${cells.join(" | ")} |`;
}

function cellsByKey(
	matrix: CapabilityMatrix,
): ReadonlyMap<string, CapabilityMatrixCell> {
	return new Map(matrix.cells.map((cell) => [cell.key, cell]));
}

export function renderCapabilityMatrixMarkdown(
	matrix: CapabilityMatrix,
): string {
	const byKey = cellsByKey(matrix);
	const lines: string[] = [
		"# HoBo capability matrix",
		"",
		"Derived from registered Resource Definitions and their trust evidence.",
		"This file is generated; edit the catalog, not the table.",
		"",
		`- Evaluation instant: \`${matrix.evaluatedAtMs}\``,
		`- Matrix digest: ${codeSpan(matrix.digest)}`,
		`- Profile registry digest: ${codeSpan(matrix.profileRegistryDigest)}`,
		`- Trust bundle digest: ${codeSpan(matrix.trustBundleDigest)}`,
		"",
		"## Coverage",
		"",
		tableRow(["primitive \\ runtime", ...BINDLE_RUNTIMES]),
		tableRow(["---", ...BINDLE_RUNTIMES.map(() => "---")]),
	];

	for (const primitive of BINDLE_PRIMITIVES) {
		const columns = BINDLE_RUNTIMES.map((runtime) => {
			const cell = byKey.get(cellKey(primitive, runtime));
			if (cell === undefined) return "—";
			return `${cell.verdict}<br>${availableSummary(cell)}`;
		});
		lines.push(tableRow([primitive, ...columns]));
	}

	lines.push("", LEGEND, "", "## Registered candidates", "");

	const occupied = matrix.cells.filter((cell) => cell.candidates.length > 0);
	if (occupied.length === 0) {
		lines.push(
			"No definition is registered for any cell. The matrix is empty because",
			"the catalog is, not because coverage was omitted.",
		);
	} else {
		for (const cell of occupied) {
			lines.push(`### ${cell.key}`, "", `- verdict: ${cell.verdict}`);
			for (const bucket of CANDIDATE_BUCKETS) {
				const occupancy = cell.buckets[bucket];
				if (occupancy.available.length === 0) continue;
				lines.push(
					`- ${bucket}: ${occupancy.available.map(identifier).join(", ")}`,
				);
			}
			const heldBack = CANDIDATE_BUCKETS.flatMap((bucket) =>
				cell.buckets[bucket].unavailable.map(
					(id) => `${identifier(id)} (${bucket})`,
				),
			);
			if (heldBack.length > 0) {
				lines.push(`- held back: ${heldBack.join(", ")}`);
			}
			lines.push("");
		}
	}

	lines.push(...providerBreakdown(occupied));

	if (matrix.excluded.length > 0) {
		lines.push("## Excluded claims", "");
		for (const exclusion of matrix.excluded) {
			const subject = [exclusion.definitionId, exclusion.profileId]
				.filter(Boolean)
				.map(identifier)
				.join(" → ");
			lines.push(
				`- ${subject}: ${exclusion.code} — ${EXCLUSION_ACTION[exclusion.code]}`,
			);
		}
		lines.push("");
	}

	return `${lines.join("\n").replace(/\n+$/u, "")}\n`;
}
