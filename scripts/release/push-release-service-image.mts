#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ghcrImageTags, parseReleaseRef } from "../lib/release-version.mts";
import {
	buildCandidate,
	exportReleaseOciLayout,
	guardReleaseOciDisk,
} from "./build-release-oci-image.mts";
import { ensureReleaseRuntimeImage } from "./build-release-runtime-image.mts";
import {
	publishReleaseGhcrImages,
	type ReleaseImage,
} from "./push-release-ghcr-images.mts";
import {
	type DeployStage,
	deployPackage,
	releaseOciStagingLocation,
} from "./stage-release-oci-app.mts";

const root = join(import.meta.dirname, "..", "..");

type ServiceImage = Readonly<{
	title: string;
	description: string;
	stage: DeployStage | undefined;
}>;

const AUTHORITY_PACKAGE = {
	kind: "deploy",
	packageName: "@hobo/fleet-authority",
	buildFilter: "@hobo/fleet-authority...",
	appPath: "app",
} as const;

export const SERVICE_IMAGES = {
	"hobo-fleet-authority": {
		title: "HoBo Fleet authority",
		description:
			"Enrollment, credentials, registry and auth callout for a HoBo fleet",
		stage: {
			...AUTHORITY_PACKAGE,
			wrappers: [
				{
					name: "hobo-fleet-authority",
					entrypoint: "dist/bin/hobo-fleet-authority.js",
				},
			],
			bundle: { entries: ["dist/bin/hobo-fleet-authority.js"] },
		},
	},
	"hobo-fleet-witness": {
		title: "HoBo Fleet witness",
		description: "Co-signs the fleet audit chain's checkpoints",
		stage: {
			...AUTHORITY_PACKAGE,
			wrappers: [
				{
					name: "hobo-fleet-witness",
					entrypoint: "dist/bin/hobo-fleet-witness.js",
				},
			],
			bundle: { entries: ["dist/bin/hobo-fleet-witness.js"] },
		},
	},
	"hobo-fleet-relay": {
		title: "HoBo Fleet relay",
		description: "Peer-to-peer relay for HoBo fleet devices",
		stage: undefined,
	},
} as const satisfies Record<string, ServiceImage>;

export type ServiceImageId = keyof typeof SERVICE_IMAGES;

export const SERVICE_IMAGE_IDS: readonly ServiceImageId[] = [
	"hobo-fleet-authority",
	"hobo-fleet-witness",
	"hobo-fleet-relay",
];

export function parseServiceImageId(value: string): ServiceImageId {
	const id = SERVICE_IMAGE_IDS.find((candidate) => candidate === value);
	if (id === undefined)
		throw new Error(
			`unknown service image id: ${value} (one of ${SERVICE_IMAGE_IDS.join(", ")})`,
		);
	return id;
}

export function serviceImageDockerfile(id: ServiceImageId): string {
	return `deploy/release/images/${id}/Dockerfile`;
}

export function serviceImageCandidateTag(id: ServiceImageId): string {
	return `${id}:candidate`;
}

export function serviceImageBuildArgs(input: {
	id: ServiceImageId;
	toolchain: string;
	version: string;
	revision: string;
	contextDir: string;
}): string[] {
	const image = SERVICE_IMAGES[input.id];
	const labels = [
		"org.opencontainers.image.source=https://github.com/Hobo-Labs/HoBo",
		`org.opencontainers.image.version=${input.version}`,
		`org.opencontainers.image.revision=${input.revision}`,
		"org.opencontainers.image.licenses=MIT",
		`org.opencontainers.image.title=${image.title}`,
		`org.opencontainers.image.description=${image.description}`,
		`io.hobo.release.image=${input.id}`,
	];
	return [
		"build",
		"-f",
		join(root, serviceImageDockerfile(input.id)),
		"--build-arg",
		`HOBO_TOOLCHAIN_IMAGE=${input.toolchain}`,
		"--build-arg",
		`HOBO_RELEASE_VERSION=${input.version}`,
		"--build-arg",
		`HOBO_RELEASE_REVISION=${input.revision}`,
		...labels.flatMap((label) => ["--label", label]),
		"-t",
		serviceImageCandidateTag(input.id),
		input.contextDir,
	];
}

export function shipsServiceImages(releaseRef: string): boolean {
	return parseReleaseRef(releaseRef).train === "full";
}

export const IROH_RELAY_VERSION = "1.4.1";

export type IrohRelayAsset = Readonly<{ url: string; sha256: string }>;

const IROH_RELAY_TARGETS = {
	x64: {
		target: "x86_64-unknown-linux-musl",
		sha256: "75254641e3fad7fcbac6dee4d485556fbe06ef708340a9d8810469270ba626b8",
	},
	arm64: {
		target: "aarch64-unknown-linux-musl",
		sha256: "3fc0c2d67c1cd66250bf82f3e2f17a985b7081a3d272186bad9d63e3f2347b38",
	},
} as const;

export function irohRelayAsset(arch: string): IrohRelayAsset {
	const pinned =
		arch === "x64" || arch === "arm64" ? IROH_RELAY_TARGETS[arch] : undefined;
	if (pinned === undefined) throw new Error(`no pinned iroh relay for ${arch}`);
	return {
		url: `https://github.com/n0-computer/iroh/releases/download/v${IROH_RELAY_VERSION}/iroh-relay-v${IROH_RELAY_VERSION}-${pinned.target}.tar.gz`,
		sha256: pinned.sha256,
	};
}

function stageIrohRelay(stagingRoot: string): void {
	const asset = irohRelayAsset(process.arch);
	const archive = join(stagingRoot, "iroh-relay.tar.gz");
	const exec = (command: string, args: readonly string[]) => {
		const result = spawnSync(command, [...args], { stdio: "inherit" });
		if (result.status !== 0)
			throw new Error(`${command} ${args.join(" ")} failed (${result.status})`);
	};
	exec("curl", ["-fsSL", "-o", archive, asset.url]);
	const actual = createHash("sha256")
		.update(readFileSync(archive))
		.digest("hex");
	if (actual !== asset.sha256)
		throw new Error(
			`iroh relay archive ${asset.url} has sha256 ${actual}, not the pinned ${asset.sha256}`,
		);
	exec("tar", ["-xzf", archive, "-C", stagingRoot, "./iroh-relay"]);
	rmSync(archive, { force: true });
	chmodSync(join(stagingRoot, "iroh-relay"), 0o755);
}

export function buildServiceImage(input: {
	id: ServiceImageId;
	releaseRef: string;
	repository: string;
	revision: string;
	toolchain: string;
}): ReleaseImage {
	const parsed = parseReleaseRef(input.releaseRef);
	const [tag] = ghcrImageTags(input.repository, input.id, parsed);
	if (tag === undefined) throw new Error(`no GHCR tag for ${input.id}`);
	const staging = releaseOciStagingLocation(input.id, { root });
	rmSync(staging.stagingRoot, { recursive: true, force: true });
	mkdirSync(staging.stagingRoot, { recursive: true });
	try {
		const stage = SERVICE_IMAGES[input.id].stage;
		if (stage === undefined) stageIrohRelay(staging.stagingRoot);
		else
			deployPackage(root, staging.stagingRoot, stage, false, staging.hardlink);
		writeFileSync(
			join(staging.stagingRoot, ".dockerignore"),
			stage === undefined
				? "*\n!.dockerignore\n!iroh-relay\n"
				: "*\n!.dockerignore\n!app/\n!app/**\n",
		);
		guardReleaseOciDisk(staging.stagingRoot, [], [input.toolchain]);
		buildCandidate(
			input.id,
			input.toolchain,
			serviceImageBuildArgs({
				id: input.id,
				toolchain: input.toolchain,
				version: parsed.semver,
				revision: input.revision,
				contextDir: staging.stagingRoot,
			}),
		);
	} finally {
		rmSync(staging.stagingRoot, { recursive: true, force: true });
	}
	const candidate = serviceImageCandidateTag(input.id);
	const layoutDir = mkdtempSync(
		join(process.env.RUNNER_TEMP?.trim() || tmpdir(), `hobo-oci-${input.id}-`),
	);
	try {
		const layout = exportReleaseOciLayout(candidate, layoutDir);
		const repository = tag.slice(0, tag.lastIndexOf(":"));
		return {
			id: input.id,
			line: `${repository}@${layout.digest}`,
			layout,
			layoutDir,
		};
	} catch (error) {
		rmSync(layoutDir, { recursive: true, force: true });
		throw error;
	} finally {
		spawnSync("docker", ["image", "rm", "--force", candidate], {
			stdio: "ignore",
		});
	}
}

async function main(): Promise<void> {
	const [value, digestListPath] = process.argv.slice(2);
	const releaseRef = process.env.HOBO_RELEASE_VERSION?.trim() ?? "";
	const repository = process.env.GITHUB_REPOSITORY?.trim() ?? "";
	const freightHome = process.env.HOBO_RELEASE_CD_HOME?.trim() ?? "";
	if (!value || !digestListPath || !releaseRef || !repository || !freightHome) {
		console.error(
			"usage: HOBO_RELEASE_VERSION=... GITHUB_REPOSITORY=... HOBO_RELEASE_CD_HOME=... push-release-service-image.mts <image-id> <digest-list-path>",
		);
		process.exit(2);
	}
	const id = parseServiceImageId(value);
	if (!shipsServiceImages(releaseRef)) {
		console.log(`${releaseRef} does not ship ${id}; nothing to publish`);
		writeFileSync(digestListPath, "", "utf8");
		return;
	}
	const revision =
		process.env.HOBO_RELEASE_REVISION?.trim() ||
		process.env.GITHUB_SHA?.trim() ||
		"";
	if (!revision)
		throw new Error("HOBO_RELEASE_REVISION or GITHUB_SHA required to publish");
	const image = buildServiceImage({
		id,
		releaseRef,
		repository,
		revision,
		toolchain:
			process.env.HOBO_RELEASE_TOOLCHAIN_IMAGE?.trim() ||
			ensureReleaseRuntimeImage(root),
	});
	try {
		await publishReleaseGhcrImages({
			releaseRef,
			repository,
			freightHome,
			images: [image],
			imageId: id,
		});
	} finally {
		if (image.layoutDir)
			rmSync(image.layoutDir, { recursive: true, force: true });
	}
	writeFileSync(digestListPath, `${image.line}\n`, "utf8");
	console.log(image.line);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		await main();
	} catch (error) {
		console.error(
			`::error::${error instanceof Error ? error.message : String(error)}`,
		);
		process.exit(1);
	}
}
