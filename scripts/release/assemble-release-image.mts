import { spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
	assembleOciImage,
	readBaseImage,
	UnsupportedDockerfile,
} from "./oci-assemble.mts";

export function releaseOciCacheDir(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const configured = env.HOBO_RELEASE_OCI_CACHE_DIR?.trim();
	if (configured) return configured;
	const base =
		env.RUNNER_TOOL_CACHE?.trim() ||
		env.XDG_CACHE_HOME?.trim() ||
		join(homedir(), ".cache");
	return join(base, "hobo", "release-oci");
}

export function assemblerEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.HOBO_RELEASE_OCI_ASSEMBLER?.trim() !== "0";
}

function dockerText(args: readonly string[]): string | undefined {
	const result = spawnSync("docker", args, { encoding: "utf8" });
	return result.status === 0 ? result.stdout.trim() : undefined;
}

function digestHex(digest: string): string {
	return digest.replace(/^sha256:/u, "");
}

export function toolchainLayout(
	toolchainRef: string,
	cacheDir: string,
): string {
	const id = dockerText([
		"image",
		"inspect",
		"--format",
		"{{.Id}}",
		toolchainRef,
	]);
	if (!id)
		throw new UnsupportedDockerfile(
			`toolchain image ${toolchainRef} is not in the local image store`,
		);
	const dir = join(cacheDir, "toolchain", digestHex(id));
	if (existsSync(join(dir, "index.json"))) return dir;
	const partial = `${dir}.partial-${process.pid}`;
	rmSync(partial, { recursive: true, force: true });
	mkdirSync(partial, { recursive: true });
	const saved = spawnSync(
		"bash",
		[
			"-o",
			"pipefail",
			"-c",
			'docker save "$1" | tar -xf - -C "$2"',
			"bash",
			toolchainRef,
			partial,
		],
		{
			stdio: ["ignore", "inherit", "inherit"],
		},
	);
	if (saved.status !== 0) {
		rmSync(partial, { recursive: true, force: true });
		throw new Error(`docker save ${toolchainRef} failed (${saved.status})`);
	}
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dirname(dir), { recursive: true });
	renameSync(partial, dir);
	for (const stale of readdirSync(dirname(dir))) {
		if (stale !== digestHex(id))
			rmSync(join(dirname(dir), stale), { recursive: true, force: true });
	}
	return dir;
}

export function candidateLayoutDir(imageId: string, cacheDir: string): string {
	return join(cacheDir, "candidates", imageId);
}

export type AssembleReleaseInput = Readonly<{
	imageId: string;
	dockerfile: string;
	contextDir: string;
	toolchainRef: string;
	candidateRef: string;
	buildArgs: ReadonlyMap<string, string>;
	labels: ReadonlyMap<string, string>;
	env?: NodeJS.ProcessEnv;
}>;

export async function assembleReleaseImage(
	input: AssembleReleaseInput,
): Promise<string> {
	const env = input.env ?? process.env;
	const cacheDir = releaseOciCacheDir(env);
	const epoch = Number(env.SOURCE_DATE_EPOCH?.trim() || "0");
	const outDir = candidateLayoutDir(input.imageId, cacheDir);
	const image = await assembleOciImage({
		dockerfile: input.dockerfile,
		buildArgs: input.buildArgs,
		labels: input.labels,
		baseLayout: toolchainLayout(input.toolchainRef, cacheDir),
		contextDir: input.contextDir,
		stageLayout: (ref) => assembledLayoutFor(ref, env),
		outDir,
		refName: input.candidateRef,
		cache: { dir: join(cacheDir, "layers") },
		epoch: Number.isFinite(epoch) ? epoch : 0,
		created: new Date().toISOString(),
	});
	if (!loadAssembledImage(outDir, input.candidateRef, image))
		throw new Error(
			`docker load of the assembled ${input.imageId} layout failed`,
		);
	return image.digest;
}

export function loadAssembledImage(
	dir: string,
	ref: string,
	image: Readonly<{
		digest: string;
		config: string;
		layer: { digest: string };
	}>,
	driverStatus = dockerText([
		"info",
		"--format",
		"{{range .DriverStatus}}{{println (index . 0) (index . 1)}}{{end}}",
	]),
	load = loadLayout,
): boolean {
	const legacy =
		driverStatus !== undefined &&
		!driverStatus
			.split("\n")
			.includes("driver-type io.containerd.snapshotter.v1");
	if (legacy && loadDockerArchive(dir, ref, image.config, load)) return true;
	const ownBlobs = [image.digest, image.config, image.layer.digest].map(
		(digest) => `blobs/${digest.replace(":", "/")}`,
	);
	return (
		load(dir, ["index.json", "oci-layout", ...ownBlobs], ref, image.digest) ||
		load(dir, ["."], ref, image.digest) ||
		(!legacy && loadDockerArchive(dir, ref, image.config, load))
	);
}

export function dockerArchiveManifest(layout: string, ref: string) {
	const { manifest } = readBaseImage(layout);
	const blob = (digest: string) => `blobs/${digest.replace(":", "/")}`;
	return {
		Config: blob(manifest.config.digest),
		RepoTags: [ref],
		Layers: manifest.layers.map(({ digest }) => blob(digest)),
	};
}

function loadDockerArchive(
	layout: string,
	ref: string,
	config: string,
	load: typeof loadLayout,
): boolean {
	const manifest = dockerArchiveManifest(layout, ref);
	const scratch = mkdtempSync(join(tmpdir(), "hobo-oci-docker-load-"));
	try {
		writeFileSync(join(scratch, "manifest.json"), JSON.stringify([manifest]));
		return load(
			layout,
			[
				"-C",
				scratch,
				"manifest.json",
				"-C",
				layout,
				manifest.Config,
				...new Set(manifest.Layers),
			],
			ref,
			config,
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

function loadLayout(
	dir: string,
	members: readonly string[],
	ref: string,
	digest: string,
): boolean {
	const loaded = spawnSync(
		"bash",
		[
			"-o",
			"pipefail",
			"-c",
			'dir="$1"; shift; tar -C "$dir" -cf - "$@" | docker load -q',
			"bash",
			dir,
			...members,
		],
		{ stdio: ["ignore", "inherit", "pipe"] },
	);
	return (
		loaded.status === 0 &&
		dockerText(["image", "inspect", "--format", "{{.Id}}", ref]) === digest
	);
}

function linkTree(from: string, to: string): void {
	for (const name of readdirSync(from)) {
		const source = join(from, name);
		const target = join(to, name);
		if (statSync(source).isDirectory()) {
			mkdirSync(target, { recursive: true });
			linkTree(source, target);
		} else if (!existsSync(target)) {
			try {
				linkSync(source, target);
			} catch {
				writeFileSync(target, readFileSync(source));
			}
		}
	}
}

export function assembledLayoutFor(
	ref: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const candidates = join(releaseOciCacheDir(env), "candidates");
	if (!existsSync(candidates)) return undefined;
	const id = dockerText(["image", "inspect", "--format", "{{.Id}}", ref]);
	if (!id) return undefined;
	for (const imageId of readdirSync(candidates)) {
		const layout = join(candidates, imageId);
		const indexPath = join(layout, "index.json");
		if (!existsSync(indexPath)) continue;
		const index = JSON.parse(readFileSync(indexPath, "utf8")) as {
			manifests?: { digest?: string }[];
		};
		if (
			index.manifests?.[0]?.digest === id ||
			readBaseImage(layout).manifest.config.digest === id
		)
			return layout;
	}
	return undefined;
}

export function reuseAssembledLayout(
	localTag: string,
	dir: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const layout = assembledLayoutFor(localTag, env);
	if (layout === undefined) return false;
	mkdirSync(dir, { recursive: true });
	linkTree(layout, dir);
	process.stdout.write(
		`release OCI: reused the assembled layout for ${localTag} (${relative(releaseOciCacheDir(env), layout)})\n`,
	);
	return true;
}

type AssembleReleaseArgs = Readonly<{
	imageId: string;
	dockerfile: string;
	contextDir: string;
	toolchainRef: string;
	candidateRef: string;
	buildArgs: Record<string, string>;
	labels: Record<string, string>;
}>;

export const ASSEMBLE_UNSUPPORTED_EXIT = 3;

export function assembleReleaseImageSync(
	input: AssembleReleaseArgs,
): "assembled" | "unsupported" {
	const result = spawnSync(
		process.execPath,
		["--no-warnings", import.meta.filename, JSON.stringify(input)],
		{
			stdio: "inherit",
			env: {
				...process.env,
				UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? "8",
			},
		},
	);
	if (result.status === 0) return "assembled";
	if (result.status === ASSEMBLE_UNSUPPORTED_EXIT) return "unsupported";
	throw new Error(
		`release OCI assembly of ${input.imageId} failed (${result.status ?? result.signal})`,
	);
}

if (process.argv[1] === import.meta.filename) {
	const args = JSON.parse(process.argv[2] ?? "{}") as AssembleReleaseArgs;
	try {
		const started = performance.now();
		const digest = await assembleReleaseImage({
			imageId: args.imageId,
			dockerfile: args.dockerfile,
			contextDir: args.contextDir,
			toolchainRef: args.toolchainRef,
			candidateRef: args.candidateRef,
			buildArgs: new Map(Object.entries(args.buildArgs)),
			labels: new Map(Object.entries(args.labels)),
		});
		process.stdout.write(
			`release OCI: assembled ${args.candidateRef} ${digest} in ${((performance.now() - started) / 1000).toFixed(1)}s without docker build\n`,
		);
	} catch (error) {
		if (error instanceof UnsupportedDockerfile) {
			process.stderr.write(
				`release OCI: ${args.imageId} needs docker build (${error.message})\n`,
			);
			process.exit(ASSEMBLE_UNSUPPORTED_EXIT);
		}
		throw error;
	}
}
