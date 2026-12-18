import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type JsonValue, toJson } from "@bufbuild/protobuf";
import { ReasonStructuredDetailSchema } from "@hobo/cd-core";
import { describe, expect, it } from "vitest";
import { validateReasonStructuredDetail } from "../src/release-freight-detail.js";

const schema = fileURLToPath(
	new URL("../data-models/release_reason.cue", import.meta.url),
);

function cueBinaryOnPath(
	command: string,
	args: readonly string[],
): string | undefined {
	try {
		return (
			execFileSync(command, args, { encoding: "utf8" }).trim() || undefined
		);
	} catch {
		return undefined;
	}
}

function findCue(): string | undefined {
	if (process.env.HOBO_CUE_BIN && existsSync(process.env.HOBO_CUE_BIN))
		return process.env.HOBO_CUE_BIN;
	return (
		cueBinaryOnPath("which", ["cue"]) ??
		cueBinaryOnPath("mise", ["which", "cue"])
	);
}

const cue = findCue();
if (
	!cue &&
	(process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true")
) {
	throw new Error(
		"cue binary is required in CI; run `mise install` before agent:check",
	);
}

function vet(definition: string, value: JsonValue) {
	if (!cue) throw new Error("cue missing");
	const result = spawnSync(
		cue,
		["vet", "-d", definition, schema, "json:", "-"],
		{
			input: JSON.stringify(value),
			encoding: "utf8",
		},
	);
	if (result.error) throw result.error;
	return { ok: result.status === 0, output: result.stderr + result.stdout };
}

describe.skipIf(!cue)("release diagnostics shape", () => {
	it("accepts structured release Freight detail emitted by validateReasonStructuredDetail", () => {
		const structured = validateReasonStructuredDetail({
			credentialRef: "github-app://Hobo-Labs/HoBo",
			requestedScope: "cd-realize:hobo-release/pages-candidate",
			detailKind: "scope-not-allowed",
		});
		if (!structured) throw new Error("expected structured fixture");
		const json = toJson(ReasonStructuredDetailSchema, structured);
		const result = vet("ReasonStructuredDetail", json);
		expect(result.ok, result.output).toBe(true);
		const mismatch = validateReasonStructuredDetail({
			credentialRef: "github-app://Hobo-Labs/HoBo",
			requestedScope: "github-app://Other/Repo",
			detailKind: "repository-mismatch",
		});
		if (!mismatch) throw new Error("expected repository-mismatch fixture");
		expect(
			vet(
				"ReasonStructuredDetail",
				toJson(ReasonStructuredDetailSchema, mismatch),
			).ok,
		).toBe(true);
		expect(
			vet("ReasonStructuredDetail", {
				credentialRef: "github-app://Hobo-Labs/HoBo",
				requestedScope: "cd-realize:evil",
				detailKind: "repository-mismatch",
			}).ok,
		).toBe(false);
		const pagesReject = validateReasonStructuredDetail({
			credentialRef: "github-app://Hobo-Labs/HoBo",
			requestedScope: "cd-realize:hobo-release/pages-candidate",
			detailKind: "github-permission-missing",
		});
		if (!pagesReject)
			throw new Error("expected github pages structured fixture");
		expect(
			vet(
				"ReasonStructuredDetail",
				toJson(ReasonStructuredDetailSchema, pagesReject),
			).ok,
		).toBe(true);
		const ociReject = validateReasonStructuredDetail({
			credentialRef: "owner://GHCR_PUBLISH",
			requestedScope: "POST:403",
			detailKind: "oci-http-status",
		});
		if (!ociReject) throw new Error("expected oci structured fixture");
		expect(
			vet(
				"ReasonStructuredDetail",
				toJson(ReasonStructuredDetailSchema, ociReject),
			).ok,
		).toBe(true);
	});

	it("accepts each oci structured shape and rejects secret-bearing scopes", () => {
		const labels = (length: number) => {
			const parts: string[] = [];
			let left = length;
			while (left > 0) {
				if (left <= 63) {
					parts.push("a".repeat(left));
					break;
				}
				parts.push("a".repeat(63));
				left -= 64;
			}
			return parts.join(".");
		};
		const accepted: readonly (readonly [string, string])[] = [
			["oci-upload-foreign-host", "foreign-host"],
			["oci-upload-path", "blob-upload-path"],
			["oci-http-status", "POST:403"],
			["oci-http-status", "DELETE:500"],
			["oci-blob-size", "over-transport-bound"],
			["oci-blob-not-observed", "post-upload"],
			["oci-credential-refused", "cd-realize:hobo-release/oci-candidate"],
		];
		for (const [detailKind, requestedScope] of accepted) {
			const structured = validateReasonStructuredDetail({
				credentialRef: "owner://GHCR_PUBLISH",
				requestedScope,
				detailKind,
			});
			expect(structured, detailKind).toBeDefined();
			if (!structured) continue;
			const result = vet(
				"ReasonStructuredDetail",
				toJson(ReasonStructuredDetailSchema, structured),
			);
			expect(result.ok, `${detailKind} ${result.output}`).toBe(true);
		}
		const rejected: readonly (readonly [string, string])[] = [
			[
				"oci-upload-foreign-host",
				"https://evil.example/v2/blobs/uploads/abc?_state=sekret",
			],
			["oci-upload-foreign-host", labels(254)],
			["oci-upload-foreign-host", labels(253)],
			["oci-upload-foreign-host", "upload.foreign.test"],
			["oci-upload-path", "POST:403"],
			["oci-http-status", "upload.foreign.test"],
			["oci-credential-refused", "registry-basic"],
			["oci-blob-size", "post-upload"],
		];
		for (const [detailKind, requestedScope] of rejected) {
			expect(
				vet("ReasonStructuredDetail", {
					credentialRef: "owner://GHCR_PUBLISH",
					requestedScope,
					detailKind,
				}).ok,
				detailKind,
			).toBe(false);
		}
	});
});
