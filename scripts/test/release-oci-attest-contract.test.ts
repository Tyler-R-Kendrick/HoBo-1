import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");

function parseReleaseJobBlock(workflowText: string, jobId: string): string {
	const jobRe = new RegExp(`^  ${jobId}:`, "m");
	const match = jobRe.exec(workflowText);
	if (!match) {
		throw new Error(`workflow missing job ${jobId}`);
	}
	const start = match.index;
	const rest = workflowText.slice(start + 1);
	const nextJob = rest.search(/^ {2}[a-z][a-z0-9-]+:/m);
	return nextJob === -1
		? workflowText.slice(start)
		: workflowText.slice(start, start + 1 + nextJob);
}

/** Mirrors release-oci-attest composite digest grep (grep -F "/${imageId}@"). */
export function selectDigestRefFromList(
	listText: string,
	imageId: string,
): string | undefined {
	const needle = `/${imageId}@`;
	for (const line of listText.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.includes(needle)) return trimmed;
	}
	return undefined;
}

describe("release-oci-attest composite action", () => {
	const actionYml = readFileSync(
		join(root, ".github/actions/release-oci-attest/action.yml"),
		"utf8",
	);

	it("logs into GHCR before attest-build-provenance (self-hosted needs config.json)", () => {
		const loginIdx = actionYml.indexOf("docker login ghcr.io");
		const attestIdx = actionYml.indexOf("attest-build-provenance");
		expect(loginIdx).toBeGreaterThan(0);
		expect(attestIdx).toBeGreaterThan(loginIdx);
		expect(actionYml).toMatch(/mkdir -p "\$\{HOME\}\/\.docker"/u);
	});

	it("requires ghcr-token and ghcr-username inputs for login", () => {
		expect(actionYml).toMatch(/ghcr-token:/u);
		expect(actionYml).toMatch(/ghcr-username:/u);
	});

	it("fails fast when digest list file is missing", () => {
		expect(actionYml).toMatch(/digest list not found/u);
	});

	it("generates a CycloneDX SBOM with syft before attest-sbom", () => {
		const syftIdx = actionYml.indexOf("mise exec -- syft");
		const sbomAttestIdx = actionYml.indexOf("attest-sbom");
		expect(syftIdx).toBeGreaterThan(0);
		expect(sbomAttestIdx).toBeGreaterThan(syftIdx);
		expect(actionYml).toMatch(/cyclonedx-json=/u);
	});

	it("scans the pushed digest from the registry, not the local docker daemon", () => {
		expect(actionYml).toMatch(/syft "registry:\$\{image_ref\}"/u);
		expect(actionYml).not.toMatch(/syft "docker:/u);
	});

	it("retries the registry scan on a bounded budget (GHCR digest visibility lag)", () => {
		expect(actionYml).toMatch(
			/until mise exec -- syft "registry:\$\{image_ref\}"/u,
		);
		expect(actionYml).toMatch(/attempt\}" -ge 12/u);
		expect(actionYml).toMatch(/sleep 10/u);
	});

	it("validates the SBOM is CycloneDX before attesting it", () => {
		const syftIdx = actionYml.indexOf("mise exec -- syft");
		const checkIdx = actionYml.indexOf("is not CycloneDX JSON");
		const sbomAttestIdx = actionYml.indexOf("attest-sbom");
		expect(checkIdx).toBeGreaterThan(syftIdx);
		expect(sbomAttestIdx).toBeGreaterThan(checkIdx);
		expect(actionYml).toMatch(
			/"bomFormat"\[\[:space:\]\]\*:\[\[:space:\]\]\*"CycloneDX"/u,
		);
	});

	it("installs locked syft before exec (attest jobs run no preflight)", () => {
		const installIdx = actionYml.indexOf("mise install --locked syft");
		const execIdx = actionYml.indexOf("mise exec -- syft");
		expect(installIdx).toBeGreaterThan(0);
		expect(execIdx).toBeGreaterThan(installIdx);
	});

	it("attests provenance before SBOM generation so syft failure cannot kill it", () => {
		const provenanceIdx = actionYml.indexOf("attest-build-provenance");
		const syftIdx = actionYml.indexOf("mise exec -- syft");
		expect(syftIdx).toBeGreaterThan(provenanceIdx);
	});

	it("passes sbom-path into attest-sbom", () => {
		const sbomAttestIdx = actionYml.indexOf("attest-sbom");
		const block = actionYml.slice(sbomAttestIdx);
		expect(block).toMatch(
			/sbom-path:\s*\$\{\{\s*steps\.sbom\.outputs\.path\s*\}\}/u,
		);
	});
});

/** Jobs that hold release runners or the main-train concurrency queue must not use `always()`. */
const RELEASE_PUBLISH_CHAIN_JOBS = [
	"release-toolchain-image",
	"release-oci-build-tag",
	"release-oci-build-cli",
	"release-qualify",
	"release-publish",
	"release-publish-cli",
	"release-npm",
] as const;

function jobIfBlock(block: string): string {
	const match = /^ {4}if: >?-\n((?: {6}.*(?:\n|$))+)/m.exec(block);
	if (match?.[1]) return match[1].replace(/\s+/g, " ").trim();
	const single = /^ {4}if: (.+)$/m.exec(block);
	if (single?.[1]) return single[1].trim();
	throw new Error("job block missing if:");
}

describe("release attest workflow jobs", () => {
	const hoboWorkflow = readFileSync(
		join(root, ".github/workflows/release-hobo.yml"),
		"utf8",
	);

	for (const jobId of RELEASE_PUBLISH_CHAIN_JOBS) {
		it(`${jobId} does not gate on always()`, () => {
			const block = parseReleaseJobBlock(hoboWorkflow, jobId);
			expect(jobIfBlock(block)).toBe(
				`\${{ !cancelled() && needs.relay-${jobId}.result == 'success' }}`,
			);
			expect(block).toContain(
				`runs-on: \${{ needs.relay-${jobId}.outputs.runner }}`,
			);
			const cond = jobIfBlock(
				parseReleaseJobBlock(hoboWorkflow, `relay-${jobId}`),
			);
			expect(cond).toMatch(/^!cancelled\(\)/);
			expect(cond).not.toMatch(/\balways\(\)/);
		});
	}

	for (const [jobId, build, images] of [
		["release-publish", "release-oci-build-tag", "images_first"],
		["release-publish-cli", "release-oci-build-cli", "images_after"],
	] as const) {
		it(`${jobId} waits for its images' build and the qualification`, () => {
			const block = parseReleaseJobBlock(hoboWorkflow, jobId);
			const relay = parseReleaseJobBlock(hoboWorkflow, `relay-${jobId}`);
			const cond = jobIfBlock(relay);
			expect(cond).toContain(`needs.${build}.result == 'success'`);
			expect(cond).toContain(
				"(needs.release-qualify.result == 'success' || github.event_name != 'schedule')",
			);
			expect(cond).toContain(
				`needs.release-main-train-gate.outputs.${images} != '[]'`,
			);
			for (const id of [build, "release-qualify"]) {
				expect(relay).toMatch(new RegExp(`needs: \\[[^\\]]*\\b${id}\\b`));
				expect(block).toMatch(new RegExp(`needs: \\[[^\\]]*\\b${id}\\b`));
			}
			expect(block).toContain(
				`image_id: \${{ fromJSON(needs.release-main-train-gate.outputs.${images}) }}`,
			);
		});

		it(`${jobId} attests the digest it pushed, with packages:write`, () => {
			const block = parseReleaseJobBlock(hoboWorkflow, jobId);
			expect(block).toMatch(/packages:\s*write/u);
			expect(block).toMatch(/attestations:\s*write/u);
			const push = block.indexOf("push-release-ghcr-images.mts");
			const attest = block.indexOf(
				"uses: $/.github/actions/release-oci-attest",
			);
			expect(push).toBeGreaterThan(0);
			expect(attest).toBeGreaterThan(push);
			expect(block).toMatch(
				/ghcr-token:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/u,
			);
		});
	}
});

describe("digest list selection for attestation", () => {
	const sample = [
		"ghcr.io/hobo-labs/hobo/hobo-sdk@sha256:111",
		"ghcr.io/hobo-labs/hobo/hobo-codegen@sha256:222",
		"ghcr.io/hobo-labs/hobo/hobo-cli@sha256:333",
	].join("\n");

	for (const imageId of ["hobo-sdk", "hobo-codegen", "hobo-cli"] as const) {
		it(`resolves ${imageId} from push digest artifact lines`, () => {
			expect(selectDigestRefFromList(sample, imageId)).toMatch(
				new RegExp(`/${imageId}@sha256:`),
			);
		});
	}

	it("returns undefined when image id absent", () => {
		expect(selectDigestRefFromList(sample, "hobo-missing")).toBeUndefined();
	});
});
