import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	dockerArchiveManifest,
	loadAssembledImage,
} from "../release/assemble-release-image.mts";
import { assemblyFromDockerBuild } from "../release/build-release-oci-image.mts";
import {
	assembleOciImage,
	ignored,
	parseDockerignore,
	planDockerfile,
	UnsupportedDockerfile,
} from "../release/oci-assemble.mts";

const root = join(import.meta.dirname, "..", "..");
const dirs: string[] = [];

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "oci-assemble-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function sha256(data: Buffer | string): string {
	return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

type BlobRef = Readonly<{ digest: string; size: number }>;

function writeBlob(layout: string, data: Buffer | string): BlobRef {
	const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
	const digest = sha256(bytes);
	mkdirSync(join(layout, "blobs", "sha256"), { recursive: true });
	writeFileSync(join(layout, "blobs", "sha256", digest.slice(7)), bytes);
	return { digest, size: bytes.length };
}

function baseLayout(compressed = true): string {
	const work = scratch();
	const rootfs = join(work, "rootfs");
	mkdirSync(join(rootfs, "home", "runner"), { recursive: true });
	mkdirSync(join(rootfs, "usr", "bin"), { recursive: true });
	writeFileSync(join(rootfs, "usr", "bin", "tool"), "#!/bin/sh\n");
	const layerTar = join(work, "layer.tar");
	const tar = spawnSync("tar", [
		"-C",
		rootfs,
		compressed ? "-czf" : "-cf",
		layerTar,
		"home",
		"usr",
	]);
	expect(tar.status).toBe(0);
	const layout = join(work, "layout");
	const layer = writeBlob(layout, readFileSync(layerTar));
	const config = writeBlob(
		layout,
		JSON.stringify({
			architecture: "amd64",
			os: "linux",
			config: {
				User: "1000:1000",
				Env: ["PATH=/usr/bin:/bin"],
				WorkingDir: "/home/runner",
				Labels: { "base.label": "kept" },
			},
			rootfs: { type: "layers", diff_ids: [sha256("base")] },
			history: [{ created_by: "base" }],
		}),
	);
	const manifest = writeBlob(
		layout,
		JSON.stringify({
			schemaVersion: 2,
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			config: {
				mediaType: "application/vnd.oci.image.config.v1+json",
				...config,
			},
			layers: [
				{
					mediaType: `application/vnd.oci.image.layer.v1.tar${compressed ? "+gzip" : ""}`,
					...layer,
				},
			],
		}),
	);
	writeFileSync(join(layout, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}');
	writeFileSync(
		join(layout, "index.json"),
		JSON.stringify({
			schemaVersion: 2,
			manifests: [
				{
					mediaType: "application/vnd.oci.image.manifest.v1+json",
					...manifest,
				},
			],
		}),
	);
	return layout;
}

const DOCKERFILE = `# syntax=docker/dockerfile:1.19
ARG HOBO_TOOLCHAIN_IMAGE=base:local
ARG HOBO_RELEASE_VERSION=dev
FROM \${HOBO_TOOLCHAIN_IMAGE}
ENV NODE_ENV=production APP_HOME=/app
WORKDIR /app
USER root
RUN mkdir -p /var/lib/app/git && chown 1000:1000 /var/lib/app /var/lib/app/git
COPY --chown=1000:1000 app /app
ENV PATH="/app/bin:\${PATH}"
EXPOSE 8787
VOLUME ["/var/lib/app"]
USER 1000:1000
ARG HOBO_RELEASE_VERSION
LABEL org.opencontainers.image.version="\${HOBO_RELEASE_VERSION}"
HEALTHCHECK --interval=15s --timeout=4s --retries=3 \\
    CMD node -e 'process.exit(0)'
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "main.js"]
CMD []
`;

function context(): string {
	const dir = scratch();
	mkdirSync(join(dir, "app", "bin"), { recursive: true });
	mkdirSync(join(dir, "app", "dist", "test"), { recursive: true });
	writeFileSync(join(dir, "app", "main.js"), "console.log('hi')\n");
	writeFileSync(join(dir, "app", "main.js.map"), "{}");
	writeFileSync(join(dir, "app", "README.md"), "docs");
	writeFileSync(join(dir, "app", "dist", "test", "spec.js"), "spec");
	writeFileSync(join(dir, "app", "bin", "run"), "#!/bin/sh\n");
	chmodSync(join(dir, "app", "bin", "run"), 0o755);
	symlinkSync("run", join(dir, "app", "bin", "alias"));
	for (const path of [
		"app",
		"app/bin",
		"app/bin/run",
		"app/dist",
		"app/dist/test",
	])
		chmodSync(join(dir, path), 0o755);
	for (const path of [
		"app/main.js",
		"app/main.js.map",
		"app/README.md",
		"app/dist/test/spec.js",
	])
		chmodSync(join(dir, path), 0o644);
	writeFileSync(
		join(dir, ".dockerignore"),
		"*\n!app/\n!app/**\napp/**/*.map\napp/**/test/**\napp/**/README.md\n",
	);
	writeFileSync(join(dir, "Dockerfile"), DOCKERFILE);
	return dir;
}

function readLayout(layout: string) {
	const index = JSON.parse(readFileSync(join(layout, "index.json"), "utf8"));
	const blob = (digest: string) =>
		join(layout, "blobs", "sha256", digest.slice(7));
	const manifest = JSON.parse(
		readFileSync(blob(index.manifests[0].digest), "utf8"),
	);
	const config = JSON.parse(readFileSync(blob(manifest.config.digest), "utf8"));
	const appLayer = blob(manifest.layers.at(-1).digest);
	const listing = spawnSync("tar", ["--numeric-owner", "-tvzf", appLayer], {
		encoding: "utf8",
	});
	return { index, manifest, config, listing: listing.stdout };
}

async function assemble(
	ctx: string,
	base: string,
	cache?: string,
	stageLayout: (ref: string) => string | undefined = () => undefined,
) {
	const outDir = join(scratch(), "out");
	const image = await assembleOciImage({
		dockerfile: join(ctx, "Dockerfile"),
		buildArgs: new Map([["HOBO_RELEASE_VERSION", "1.2.3"]]),
		labels: new Map([["io.hobo.release.image", "test"]]),
		baseLayout: base,
		contextDir: ctx,
		outDir,
		refName: "test-image:candidate",
		cache: { dir: cache ?? scratch() },
		created: "2026-12-07T00:00:00.000Z",
		stageLayout,
	});
	return { image, outDir, ...readLayout(outDir) };
}

describe("oci-assemble", () => {
	it("assembles an image over an uncompressed base layer exported by Docker", async () => {
		const compressed = await assemble(context(), baseLayout());
		const uncompressed = await assemble(context(), baseLayout(false));
		expect(uncompressed.config.config).toEqual(compressed.config.config);
		expect(uncompressed.listing).toEqual(compressed.listing);
		expect(
			dockerArchiveManifest(uncompressed.outDir, "test:candidate"),
		).toEqual({
			Config: `blobs/${uncompressed.image.config.replace(":", "/")}`,
			RepoTags: ["test:candidate"],
			Layers: uncompressed.manifest.layers.map(
				({ digest }: BlobRef) => `blobs/${digest.replace(":", "/")}`,
			),
		});
	});

	it("loads the backend's archive first and requires the matching image identity", async () => {
		const { image, outDir } = await assemble(context(), baseLayout(false));
		const ref = "test:candidate";
		const formats = ["legacy", "slim", "full"];
		const drivers = [
			{ status: "Backing Filesystem extfs", order: formats },
			{ status: "", order: formats },
			{
				status: "driver-type io.containerd.snapshotter.v1",
				order: ["slim", "full", "legacy"],
			},
		];
		for (const { status, order } of drivers) {
			for (const accepts of [...formats, "none"]) {
				const attempts: string[] = [];
				const loaded = loadAssembledImage(
					outDir,
					ref,
					image,
					status,
					(dir, members, loadedRef, expected) => {
						const format = members.includes("manifest.json")
							? "legacy"
							: members.includes(".")
								? "full"
								: "slim";
						expect(dir).toBe(outDir);
						expect(loadedRef).toBe(ref);
						expect(expected).toBe(
							format === "legacy" ? image.config : image.digest,
						);
						attempts.push(format);
						return format === accepts;
					},
				);
				expect(loaded).toBe(accepts !== "none");
				expect(attempts).toEqual(
					accepts === "none"
						? order
						: order.slice(0, order.indexOf(accepts) + 1),
				);
			}
		}
	});

	it("applies Dockerfile metadata the way docker build does", async () => {
		const { config, index } = await assemble(context(), baseLayout());
		expect(config.config).toMatchObject({
			User: "1000:1000",
			WorkingDir: "/app",
			Entrypoint: ["node", "main.js"],
			Cmd: [],
			ExposedPorts: { "8787/tcp": {} },
			Volumes: { "/var/lib/app": {} },
			StopSignal: "SIGTERM",
			Healthcheck: {
				Test: ["CMD-SHELL", "node -e 'process.exit(0)'"],
				Interval: 15e9,
				Timeout: 4e9,
				Retries: 3,
			},
			Labels: {
				"base.label": "kept",
				"io.hobo.release.image": "test",
				"org.opencontainers.image.version": "1.2.3",
			},
		});
		expect(config.config.Env).toEqual([
			"PATH=/app/bin:/usr/bin:/bin",
			"NODE_ENV=production",
			"APP_HOME=/app",
		]);
		expect(config.rootfs.diff_ids).toHaveLength(2);
		expect(index.manifests[0].annotations).toEqual({
			"io.containerd.image.name": "docker.io/library/test-image:candidate",
			"org.opencontainers.image.ref.name": "candidate",
		});
		expect(index.manifests[0].platform).toEqual({
			architecture: "amd64",
			os: "linux",
		});
	});

	it("writes one app layer with docker's owners and the .dockerignore applied", async () => {
		const { listing } = await assemble(context(), baseLayout());
		const rows = listing
			.trim()
			.split("\n")
			.map((line) => {
				const cols = line.split(/\s+/u);
				return `${cols[0]} ${cols[1]} ${cols.slice(5).join(" ")}`;
			});
		expect(rows).toEqual([
			"drwxr-xr-x 1000/1000 app/",
			"drwxr-xr-x 0/0 var/",
			"drwxr-xr-x 0/0 var/lib/",
			"drwxr-xr-x 1000/1000 var/lib/app/",
			"drwxr-xr-x 1000/1000 var/lib/app/git/",
			"drwxr-xr-x 1000/1000 app/bin/",
			"lrwxrwxrwx 1000/1000 app/bin/alias -> run",
			"-rwxr-xr-x 1000/1000 app/bin/run",
			"drwxr-xr-x 1000/1000 app/dist/",
			"drwxr-xr-x 1000/1000 app/dist/test/",
			"-rw-r--r-- 1000/1000 app/main.js",
		]);
	});

	it("is deterministic, reuses a cached layer, and rebuilds when a file changes", async () => {
		const ctx = context();
		const base = baseLayout();
		const cache = scratch();
		const first = await assemble(ctx, base, cache);
		const second = await assemble(ctx, base, cache);
		expect(second.image.digest).toBe(first.image.digest);
		expect(
			readdirSync(cache).some((name) => name.startsWith("base-dirs-")),
		).toBe(true);
		writeFileSync(join(ctx, "app", "main.js"), "console.log('changed')\n");
		utimesSync(
			join(ctx, "app", "main.js"),
			new Date(0),
			new Date(1_000_000_000),
		);
		const third = await assemble(ctx, base, cache);
		expect(third.image.layer.diffId).not.toBe(first.image.layer.diffId);
	});

	it("hands Dockerfiles it cannot reproduce back to docker build", async () => {
		for (const text of [
			"FROM base\nRUN apt-get install -y curl\n",
			"FROM base\nCOPY --link app /app\n",
			"FROM base\nUSER runner\nWORKDIR /srv\n",
		]) {
			const ctx = context();
			writeFileSync(join(ctx, "Dockerfile"), text);
			await expect(assemble(ctx, baseLayout())).rejects.toBeInstanceOf(
				UnsupportedDockerfile,
			);
		}
		const ctx = context();
		writeFileSync(join(ctx, "Dockerfile"), "FROM base\nCOPY app /home\n");
		await expect(assemble(ctx, baseLayout())).rejects.toThrow(/existing home/u);
	});

	it("copies a path out of an assembled stage image, keeping hard links", async () => {
		const base = baseLayout();
		const cliContext = context();
		linkSync(
			join(cliContext, "app", "main.js"),
			join(cliContext, "app", "copy.js"),
		);
		const cli = await assemble(cliContext, base);
		const mcp = context();
		writeFileSync(
			join(mcp, "Dockerfile"),
			"ARG CLI=cli:candidate\nFROM ${CLI} AS cli\nFROM base\nUSER root\nCOPY --from=cli --chown=2000:2000 /app /srv/app\n",
		);
		const cache = scratch();
		const refs: string[] = [];
		const stageLayout = (ref: string) => {
			refs.push(ref);
			return ref === "cli:candidate" ? cli.outDir : undefined;
		};
		const first = await assemble(mcp, base, cache, stageLayout);
		expect(refs).toEqual(["cli:candidate"]);
		const rows = first.listing
			.trim()
			.split("\n")
			.map((line) => {
				const cols = line.split(/\s+/u);
				return `${cols[0]} ${cols[1]} ${cols.slice(5).join(" ")}`;
			});
		expect(rows).toEqual([
			"drwxr-xr-x 2000/2000 srv/",
			"drwxr-xr-x 2000/2000 srv/app/",
			"drwxr-xr-x 2000/2000 srv/app/bin/",
			"lrwxrwxrwx 2000/2000 srv/app/bin/alias -> run",
			"-rwxr-xr-x 2000/2000 srv/app/bin/run",
			"-rw-r--r-- 2000/2000 srv/app/copy.js",
			"drwxr-xr-x 2000/2000 srv/app/dist/",
			"drwxr-xr-x 2000/2000 srv/app/dist/test/",
			"hrw-r--r-- 2000/2000 srv/app/main.js link to srv/app/copy.js",
		]);
		const contents = spawnSync(
			"tar",
			[
				"-xzOf",
				join(
					first.outDir,
					"blobs",
					"sha256",
					first.manifest.layers.at(-1).digest.slice(7),
				),
				"srv/app/copy.js",
			],
			{ encoding: "utf8" },
		);
		expect(contents.stdout).toBe("console.log('hi')\n");
		const second = await assemble(mcp, base, cache, stageLayout);
		expect(second.image.digest).toBe(first.image.digest);
		expect(
			readdirSync(cache).some((name) => name.startsWith("stage-sha256-")),
		).toBe(true);
		await expect(
			assemble(mcp, base, scratch(), () => undefined),
		).rejects.toThrow(/needs an assembled cli:candidate layout/u);
		await expect(
			assemble(mcp, base, scratch(), () => baseLayout()),
		).rejects.toThrow(/does not extend the toolchain image/u);
	});

	it("reuses the stage layer when the copy reproduces it byte for byte", async () => {
		const base = baseLayout();
		const cache = scratch();
		const cliContext = context();
		writeFileSync(
			join(cliContext, "Dockerfile"),
			"FROM base\nUSER root\nCOPY --chown=1000:1000 app /app\n",
		);
		const cli = await assemble(cliContext, base, cache);
		const mcp = context();
		writeFileSync(
			join(mcp, "Dockerfile"),
			'FROM cli AS cli\nFROM base\nUSER root\nCOPY --from=cli --chown=1000:1000 /app /app\nENTRYPOINT ["mcp"]\n',
		);
		const copied = await assemble(mcp, base, cache, () => cli.outDir);
		expect(copied.image.layer).toEqual(cli.image.layer);
		expect(copied.image.digest).not.toBe(cli.image.digest);
		expect(copied.config.config.Entrypoint).toEqual(["mcp"]);
		const changed = context();
		writeFileSync(
			join(changed, "Dockerfile"),
			"FROM cli AS cli\nFROM base\nUSER root\nCOPY --from=cli --chown=1000:1001 /app /app\n",
		);
		const rebuilt = await assemble(changed, base, cache, () => cli.outDir);
		expect(rebuilt.image.layer.digest).not.toBe(cli.image.layer.digest);
		expect(rebuilt.listing).toMatch(/1000\/1001 .* app\/main\.js/u);
	});

	it("matches .dockerignore exclusions, negations and parent directories", () => {
		const rules = parseDockerignore(
			"*\n!app/\n!app/**\napp/**/*.map\napp/**/test/**\n",
		);
		expect(ignored(rules, "Dockerfile")).toBe(true);
		expect(ignored(rules, "app")).toBe(false);
		expect(ignored(rules, "app/dist/x.js")).toBe(false);
		expect(ignored(rules, "app/dist/x.js.map")).toBe(true);
		expect(ignored(rules, "app/a/test/b/c.js")).toBe(true);
	});

	it("parses every release Dockerfile or rejects it as unsupported", () => {
		const imagesDir = join(root, "deploy", "release", "images");
		for (const id of readdirSync(imagesDir).filter(
			(name) => !name.startsWith("."),
		)) {
			const text = readFileSync(join(imagesDir, id, "Dockerfile"), "utf8");
			try {
				const plan = planDockerfile(
					text,
					new Map([
						["HOBO_TOOLCHAIN_IMAGE", "toolchain:x"],
						["HOBO_CLI_CANDIDATE", "cli:x"],
					]),
				);
				expect(plan.stages.get("")).toBe(
					id === "hobo-mcp" ? "cli:x" : "toolchain:x",
				);
			} catch (error) {
				expect(error).toBeInstanceOf(UnsupportedDockerfile);
			}
		}
	});

	it("derives the assembly from the docker build arguments", () => {
		expect(
			assemblyFromDockerBuild("hobo-cli", "toolchain:x", [
				"build",
				"-f",
				"/repo/Dockerfile",
				"--build-arg",
				"HOBO_TOOLCHAIN_IMAGE=toolchain:x",
				"--label",
				"a=b=c",
				"-t",
				"hobo-cli:candidate",
				"/stage",
			]),
		).toEqual({
			imageId: "hobo-cli",
			dockerfile: "/repo/Dockerfile",
			contextDir: "/stage",
			toolchainRef: "toolchain:x",
			candidateRef: "hobo-cli:candidate",
			buildArgs: { HOBO_TOOLCHAIN_IMAGE: "toolchain:x" },
			labels: { a: "b=c" },
		});
	});
});
