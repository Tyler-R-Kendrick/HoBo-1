import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { onTestFinished } from "vitest";
import { published } from "./cd-release-inputs.js";

const { archive, fixture, repository, mediaType } = published;
const inputs = {
	git: {
		kind: "git",
		repository: `${repository}.git`,
		commit: fixture.git.refs.slice(4, 44),
		branch: "main",
		path: "release.json",
		url: fixture.location,
	},
	github: {
		kind: "github",
		repositoryId: "42",
		installationId: 90,
		tag: "v1",
		releaseId: "10",
		assetId: "72",
		name: "site.tgz",
	},
	s3: {
		kind: "s3",
		region: "us-east-1",
		account: "111122223333",
		prefix: "shop/",
		key: "shop/site.tgz",
		bucket: "publisher-outputs",
		versionId: "saved",
		credentialRef: "owner://HOBO_CD_SOURCE_BUCKET",
	},
	ci: { kind: "ci", pipelineId: "site-pipeline" },
	https: { kind: "https", url: fixture.location },
	npm: { kind: "npm", name: "shop", version: "1.0.0" },
	oci: {
		kind: "oci",
		repository: "team/shop",
		manifest: sha256Digest(Buffer.from(fixture.document)),
		artifactType: "application/vnd.example.web.v1",
	},
};

export async function profile(
	family: keyof typeof inputs,
	existingHome?: string,
) {
	const home =
		existingHome ?? (await mkdtemp(join(tmpdir(), "cd-enrollment-")));
	if (!existingHome)
		onTestFinished(() => rm(home, { recursive: true, force: true }));
	await mkdir(join(home, "cd"), { recursive: true });
	const path = join(home, "cd", "release-inputs.json");
	const body = {
		v: 1,
		tenant: "local",
		residency: "west",
		mode: "mirror",
		copyAllowed: true,
		repository,
		trustedRootJson: JSON.stringify(fixture.trustedRoot),
		workflow: ".github/workflows/release.yml",
		ref: "refs/tags/v1.4.0",
		builderId: "https://github.com/actions/runner/github-hosted",
		maxAgeMs: 300000,
		candidates: [
			{
				source: "site",
				destination: "stage",
				releaseJson: JSON.stringify(fixture.release),
				runId: "run-12",
				attempt: 2,
				declarationPath: "declaration.json",
				outputs: [
					{
						key: "web",
						path: "site.tgz",
						encoding: "archive",
						size: archive.length,
						mediaType,
						bundleJson: JSON.stringify(fixture.signature),
						input: inputs[family],
					},
				],
			},
		],
	};
	await writeFile(path, JSON.stringify(body), { mode: 0o600 });
	return { path, home, body };
}
