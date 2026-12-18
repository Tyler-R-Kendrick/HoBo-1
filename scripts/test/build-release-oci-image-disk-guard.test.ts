import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ciRunnerImageVersion } from "../lib/ci-runner-contract.mts";
import { ensureReleaseOciDiskHeadroom } from "../lib/release-oci-disk-guard.mts";
import type { DockerCommandResult } from "../lib/runner-job-disk-prune.mts";

const GIB = 1024 * 1024 * 1024;
const DOCKER_ROOT = "/var/lib/docker";
const WORKSPACE = "/job";
const root = join(import.meta.dirname, "..", "..");
const TOOLCHAIN = "ghcr.io/hobo-labs/hobo-ci-worker:local";
const SAFE_PRUNE = ["info -f {{.DockerRootDir}}", "image prune -f"];
const TOOLCHAIN_LS =
	"image ls --no-trunc --format {{.Repository}} {{.Tag}} {{.ID}}";
const SAFE_PRUNE_TAIL =
	/builder cache and unused volumes were not pruned so candidate tags and other jobs' volumes on the shared daemon could survive/u;
const LIST_FAILED_OR_EMPTY =
	/stale hobo-ci-deps and hobo-ci-worker tags not attempted; list failed or empty/u;
const KEY_UNRESOLVED =
	/stale hobo-ci-deps and hobo-ci-worker tags not attempted; key unresolved/u;
const ROOT_HEADROOM_SKIP =
	/stale hobo-ci-deps and hobo-ci-worker tags not attempted; skipped because the docker data root has headroom/u;
const ROOT_SAMPLE_UNAVAILABLE =
	/stale hobo-ci-deps and hobo-ci-worker tags not attempted; docker data root sample unavailable/u;

function ok(stdout = ""): DockerCommandResult {
	return { status: 0, stdout, stderr: "" };
}

function commands(docker: string[][]): string[] {
	return docker.map((args) => args.join(" "));
}

function sourceBetween(
	source: string,
	startMark: string,
	endMark?: string,
): string {
	const start = source.indexOf(startMark);
	expect(start, startMark).toBeGreaterThan(-1);
	if (endMark === undefined) return source.slice(start);
	const end = source.indexOf(endMark);
	expect(end, endMark).toBeGreaterThan(start);
	return source.slice(start, end);
}

function invoke(
	sample: (path: string) => number,
	env: Readonly<Record<string, string | undefined>> = {},
	dockerImpl?: (args: readonly string[]) => DockerCommandResult,
	dockerAvailable = true,
	requiredImageRefs: readonly string[] = [],
	cwd = "/work",
	propagate = true,
	toolchainImageRefs: readonly string[] = [],
) {
	const logs: string[] = [];
	const warnings: string[] = [];
	const docker: string[][] = [];
	let thrown: unknown;
	try {
		ensureReleaseOciDiskHeadroom(
			{ RUNNER_ENVIRONMENT: "self-hosted", ...env },
			cwd,
			{
				sample,
				dockerAvailable,
				writePath: WORKSPACE,
				docker: (args) => {
					docker.push([...args]);
					return (
						dockerImpl?.(args) ??
						ok(args[0] === "info" ? `${DOCKER_ROOT}\n` : "")
					);
				},
				log: (message) => {
					logs.push(message);
				},
				warn: (message) => {
					warnings.push(message);
				},
			},
			{ requiredImageRefs, toolchainImageRefs },
		);
	} catch (error) {
		thrown = error;
		if (propagate) throw error;
	}
	return { logs, warnings, docker, thrown };
}

function lowThenHigh(): (path: string) => number {
	const seen = new Map<string, number>();
	return (path) => {
		const count = (seen.get(path) ?? 0) + 1;
		seen.set(path, count);
		return count === 1 ? 4 * GIB : 20 * GIB;
	};
}

function taggedImages(): Map<string, string> {
	return new Map([
		["hobo-cli:candidate", "cli"],
		["hobo-mcp:candidate", "mcp"],
		[TOOLCHAIN, "toolchain"],
		["other-job:prepared", "other"],
	]);
}

function trackingDocker(
	images: Map<string, string>,
	options: { dropCandidatesOnBuilderPrune?: boolean } = {},
) {
	return (args: readonly string[]): DockerCommandResult => {
		if (args[0] === "info") return ok(`${DOCKER_ROOT}\n`);
		if (args[0] === "rmi") images.delete(args[1] ?? "");
		if (
			args[0] === "builder" &&
			args[1] === "prune" &&
			options.dropCandidatesOnBuilderPrune === true
		) {
			for (const key of images.keys()) {
				if (key.includes(":candidate")) images.delete(key);
			}
		}
		if (args[0] === "image" && args[1] === "inspect") {
			const ref = args.at(-1) ?? "";
			if (!images.has(ref)) {
				return { status: 1, stdout: "", stderr: `no such image: ${ref}` };
			}
			return ok();
		}
		if (
			args[0] === "image" &&
			args[1] === "prune" &&
			args.some((arg) => arg === "-a" || arg === "--all" || arg === "-af")
		) {
			images.clear();
		}
		return ok();
	};
}

type CatalogImage = {
	repository: string;
	tag: string;
	id: string;
};

function catalogLines(images: readonly CatalogImage[]): string {
	return images
		.map((image) => `${image.repository} ${image.tag} ${image.id}`)
		.join("\n");
}

function hasTag(
	images: readonly CatalogImage[],
	repository: string,
	tag: string,
) {
	return images.some(
		(image) => image.repository === repository && image.tag === tag,
	);
}

function catalogDocker(
	images: CatalogImage[],
	options: {
		inspectIds?: ReadonlyMap<string, string>;
		failRm?: ReadonlySet<string>;
		failList?: boolean;
	} = {},
) {
	return (args: readonly string[]): DockerCommandResult => {
		if (args[0] === "info") return ok(`${DOCKER_ROOT}\n`);
		if (args[0] === "image" && args[1] === "ls") {
			if (options.failList === true) {
				return { status: 1, stdout: "", stderr: "ls failed" };
			}
			return ok(`${catalogLines(images)}\n`);
		}
		if (args[0] === "image" && args[1] === "inspect") {
			const ref = args.at(-1) ?? "";
			const pinned = options.inspectIds?.get(ref);
			if (pinned !== undefined) return ok(`${pinned}\n`);
			const found = images.find(
				(image) => `${image.repository}:${image.tag}` === ref,
			);
			if (!found) {
				return { status: 1, stdout: "", stderr: `no such image: ${ref}` };
			}
			return ok(`${found.id}\n`);
		}
		if (args[0] === "image" && args[1] === "rm") {
			const target = args.slice(2).find((arg) => !arg.startsWith("-")) ?? "";
			if (args.includes("-f") || args.includes("--force")) {
				return { status: 1, stdout: "", stderr: "force flag refused" };
			}
			if (options.failRm?.has(target) === true) {
				return { status: 1, stdout: "", stderr: `image is in use: ${target}` };
			}
			const before = images.length;
			for (let index = images.length - 1; index >= 0; index -= 1) {
				const image = images[index];
				if (image === undefined) continue;
				const named = `${image.repository}:${image.tag}`;
				if (target === named || target === image.id) images.splice(index, 1);
			}
			if (images.length === before) {
				return { status: 1, stdout: "", stderr: `no such image: ${target}` };
			}
			return ok(`${target}\n`);
		}
		return ok();
	};
}

function lowUntilThirdSample(): (path: string) => number {
	const seen = new Map<string, number>();
	return (path) => {
		const count = (seen.get(path) ?? 0) + 1;
		seen.set(path, count);
		return count >= 3 ? 20 * GIB : 4 * GIB;
	};
}

describe("release OCI disk guard", () => {
	it("does not prune when both paths are already at the 12 GiB headroom", () => {
		const images = taggedImages();
		const result = invoke(
			() => 12 * GIB,
			{ CI: "1", GITHUB_ACTIONS: "true" },
			trackingDocker(images),
		);
		expect(commands(result.docker)).toEqual(["info -f {{.DockerRootDir}}"]);
		expect(result.warnings).toEqual([]);
		expect(result.logs.join("\n")).toMatch(/headroom ok/u);
		expect(images.get("hobo-cli:candidate")).toBe("cli");
		expect(images.get(TOOLCHAIN)).toBe("toolchain");
	});

	it("runs only a dangling-image prune when either path is short, then continues once space recovers", () => {
		for (const lowPath of [DOCKER_ROOT, WORKSPACE]) {
			const images = taggedImages();
			const seen = new Map<string, number>();
			const result = invoke(
				(path) => {
					const count = (seen.get(path) ?? 0) + 1;
					seen.set(path, count);
					if (count === 1 && path === lowPath) return 4 * GIB;
					return 20 * GIB;
				},
				{ CI: "1" },
				trackingDocker(images),
			);
			expect(commands(result.docker), lowPath).toEqual(SAFE_PRUNE);
			expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
			expect(images.get("hobo-cli:candidate")).toBe("cli");
			expect(images.get("hobo-mcp:candidate")).toBe("mcp");
			expect(images.get(TOOLCHAIN)).toBe("toolchain");
			expect(images.get("other-job:prepared")).toBe("other");
		}
	});

	it("never builder-prunes, even when no required refs are set", () => {
		const result = invoke(lowThenHigh(), { CI: "1" });
		expect(commands(result.docker)).toEqual(SAFE_PRUNE);
		expect(commands(result.docker).join("\n")).not.toMatch(/builder prune/u);
		const withCaps = invoke(lowThenHigh(), {
			HOBO_RELEASE_BUILDER_CACHE_CAP: "3GB",
			HOBO_CI_WORKER_BUILDER_CACHE_CAP: "9GB",
		});
		expect(commands(withCaps.docker).join("\n")).not.toMatch(/builder prune/u);
	});

	it("throws when space stays below headroom after the safe prune", () => {
		for (const env of [{ CI: "1", GITHUB_ACTIONS: "true" }, {}] as const) {
			const images = taggedImages();
			let returned = false;
			let thrown: unknown;
			try {
				invoke(() => 4 * GIB, env, trackingDocker(images));
				returned = true;
			} catch (error) {
				thrown = error;
			}
			expect(returned).toBe(false);
			expect(thrown).toBeInstanceOf(Error);
			const message = thrown instanceof Error ? thrown.message : "";
			expect(message).toMatch(/dockerRoot=\/var\/lib\/docker/u);
			expect(message).toMatch(/workspace=\/job/u);
			expect(message).toMatch(/available=4294967296 \(4 GiB\)/u);
			expect(message).toMatch(/required headroom 12884901888 \(12 GiB\)/u);
			expect(message).toMatch(/safe prune already ran/u);
			expect(message).toMatch(LIST_FAILED_OR_EMPTY);
			expect(message).toMatch(SAFE_PRUNE_TAIL);
			expect(message).not.toMatch(
				/then stale hobo-ci-deps and hobo-ci-worker tags/u,
			);
			expect(message).not.toMatch(/builder cache capped at/u);
			expect(message).toMatch(
				/free disk on this runner or run the release OCI job on a runner with enough headroom/u,
			);
			expect(message).toMatch(/do not continue the build/u);
			expect(images.get("hobo-cli:candidate")).toBe("cli");
			expect(images.get(TOOLCHAIN)).toBe("toolchain");
			expect(images.get("other-job:prepared")).toBe("other");
		}
	});

	it("throws when only one path is still short, naming that path", () => {
		for (const lowPath of [DOCKER_ROOT, WORKSPACE]) {
			let message = "";
			expect(() =>
				invoke((path) => (path === lowPath ? 4 * GIB : 20 * GIB), {
					CI: "1",
				}),
			).toThrow(Error);
			try {
				invoke((path) => (path === lowPath ? 4 * GIB : 20 * GIB), {
					GITHUB_ACTIONS: "true",
				});
			} catch (error) {
				message = error instanceof Error ? error.message : "";
			}
			expect(message).toMatch(/release OCI build refused/u);
			expect(message).toMatch(
				lowPath === DOCKER_ROOT
					? /dockerRoot=\/var\/lib\/docker/u
					: /workspace=\/job/u,
			);
			expect(message).not.toMatch(
				lowPath === DOCKER_ROOT
					? /workspace=\/job/u
					: /dockerRoot=\/var\/lib\/docker/u,
			);
		}
	});

	it("rejects an invalid headroom before sampling or pruning", () => {
		for (const junk of ["0", "-1", "1.5", "12GB", "soon", "1e2"]) {
			const docker: string[][] = [];
			expect(
				() =>
					ensureReleaseOciDiskHeadroom(
						{ HOBO_CI_RUNNER_DISK_HEADROOM_GB: junk },
						"/work",
						{
							sample: () => {
								throw new Error("df should not run");
							},
							docker: (args) => {
								docker.push([...args]);
								return ok();
							},
							dockerAvailable: true,
							writePath: WORKSPACE,
							log: () => {},
							warn: () => {},
						},
					),
				junk,
			).toThrow(/invalid HOBO_CI_RUNNER_DISK_HEADROOM_GB/u);
			expect(docker, junk).toEqual([]);
		}
	});

	it("warns and continues when docker is missing or df cannot sample", () => {
		const missing = invoke(
			() => {
				throw new Error("df should not run");
			},
			{ CI: "true" },
			undefined,
			false,
		);
		expect(missing.docker).toEqual([]);
		expect(missing.warnings.join("\n")).toMatch(/docker unavailable/u);

		const unreadable = invoke(() => {
			throw new Error("permission denied");
		});
		expect(commands(unreadable.docker)).toEqual(["info -f {{.DockerRootDir}}"]);
		expect(unreadable.warnings.join("\n")).toMatch(
			/df sample failed path=\/var\/lib\/docker: permission denied/u,
		);
		expect(unreadable.warnings.join("\n")).toMatch(
			/df sample failed path=\/job: permission denied/u,
		);
		expect(unreadable.logs.join("\n")).not.toMatch(/headroom ok/u);
	});

	it("honors a valid HOBO_CI_RUNNER_DISK_HEADROOM_GB override", () => {
		const loose = invoke(() => 2 * GIB, {
			HOBO_CI_RUNNER_DISK_HEADROOM_GB: "1",
		});
		expect(commands(loose.docker)).toEqual(["info -f {{.DockerRootDir}}"]);
		const tight = invoke(lowThenHigh(), {
			HOBO_CI_RUNNER_DISK_HEADROOM_GB: "13",
		});
		expect(commands(tight.docker)).toEqual(SAFE_PRUNE);
	});

	it("skips the headroom check on hosted or unset runners without pruning", () => {
		for (const env of [
			{ RUNNER_ENVIRONMENT: undefined },
			{ RUNNER_ENVIRONMENT: "github-hosted", CI: "1" },
			{ RUNNER_ENVIRONMENT: "", GITHUB_ACTIONS: "true" },
		] as const) {
			const images = taggedImages();
			const result = invoke(() => 4 * GIB, env, trackingDocker(images));
			expect(commands(result.docker), JSON.stringify(env)).toEqual([]);
			expect(result.warnings.join("\n")).toMatch(/not self-hosted/u);
			expect(result.warnings.join("\n")).toMatch(
				/skipping disk headroom check/u,
			);
			expect(images.get("hobo-cli:candidate")).toBe("cli");
			expect(images.get(TOOLCHAIN)).toBe("toolchain");
		}
	});

	it("still refuses an invalid headroom on a hosted runner before skipping", () => {
		const docker: string[][] = [];
		expect(() =>
			ensureReleaseOciDiskHeadroom(
				{
					RUNNER_ENVIRONMENT: "github-hosted",
					HOBO_CI_RUNNER_DISK_HEADROOM_GB: "soon",
				},
				"/work",
				{
					sample: () => {
						throw new Error("df should not run");
					},
					docker: (args) => {
						docker.push([...args]);
						return ok();
					},
					dockerAvailable: true,
					writePath: WORKSPACE,
					log: () => {},
					warn: () => {},
				},
			),
		).toThrow(/invalid HOBO_CI_RUNNER_DISK_HEADROOM_GB/u);
		expect(docker).toEqual([]);
	});

	it("skips builder prune when required candidate tags must survive, then inspects them", () => {
		const images = taggedImages();
		const required = ["hobo-cli:candidate", "hobo-sdk:candidate"];
		images.set("hobo-sdk:candidate", "sdk");
		const result = invoke(
			lowThenHigh(),
			{ CI: "1" },
			trackingDocker(images, { dropCandidatesOnBuilderPrune: true }),
			true,
			required,
		);
		expect(commands(result.docker)).toEqual([
			"info -f {{.DockerRootDir}}",
			"image prune -f",
			"image inspect --format {{.Id}} hobo-cli:candidate",
			"image inspect --format {{.Id}} hobo-sdk:candidate",
		]);
		expect(commands(result.docker).join("\n")).not.toMatch(/builder prune/u);
		expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
		expect(result.logs.join("\n")).toMatch(
			/builder cache and unused volumes left intact so candidate tags and other jobs' volumes on the shared daemon can survive/u,
		);
		expect(images.get("hobo-cli:candidate")).toBe("cli");
		expect(images.get("hobo-sdk:candidate")).toBe("sdk");
		expect(images.get(TOOLCHAIN)).toBe("toolchain");
	});

	it("inspects required tags when headroom is already ok and does not prune", () => {
		const images = taggedImages();
		const result = invoke(
			() => 12 * GIB,
			{ CI: "1" },
			trackingDocker(images),
			true,
			["hobo-mcp:candidate"],
		);
		expect(commands(result.docker)).toEqual([
			"info -f {{.DockerRootDir}}",
			"image inspect --format {{.Id}} hobo-mcp:candidate",
		]);
		expect(result.logs.join("\n")).toMatch(/headroom ok/u);
		expect(images.get("hobo-mcp:candidate")).toBe("mcp");
	});

	it("throws when a required candidate tag is missing after prune even if space recovered", () => {
		const images = taggedImages();
		const docker = trackingDocker(images, {
			dropCandidatesOnBuilderPrune: true,
		});
		const dockerDroppingRequiredCandidateOnImagePrune: typeof docker = (
			args,
		) => {
			if (args[0] === "image" && args[1] === "prune") {
				images.delete("hobo-mcp:candidate");
			}
			return docker(args);
		};
		let returned = false;
		let thrown: unknown;
		try {
			invoke(
				lowThenHigh(),
				{ CI: "1" },
				dockerDroppingRequiredCandidateOnImagePrune,
				true,
				["hobo-mcp:candidate"],
			);
			returned = true;
		} catch (error) {
			thrown = error;
		}
		expect(returned).toBe(false);
		expect(thrown).toBeInstanceOf(Error);
		const message = thrown instanceof Error ? thrown.message : "";
		expect(message).toMatch(
			/required image hobo-mcp:candidate is missing after the disk-headroom prune/u,
		);
		expect(message).toMatch(/no such image: hobo-mcp:candidate/u);
		expect(message).toMatch(/rebuild the candidate/u);
		expect(message).toMatch(/do not continue the build/u);
		expect(message).not.toMatch(/headroom recovered/u);
	});

	it("still refuses a short disk after a no-builder prune that kept required tags", () => {
		const images = taggedImages();
		let message = "";
		try {
			invoke(() => 4 * GIB, { CI: "1" }, trackingDocker(images), true, [
				"hobo-cli:candidate",
			]);
		} catch (error) {
			message = error instanceof Error ? error.message : "";
		}
		expect(message).toMatch(/release OCI build refused/u);
		expect(message).toMatch(/safe prune already ran/u);
		expect(message).toMatch(LIST_FAILED_OR_EMPTY);
		expect(message).toMatch(SAFE_PRUNE_TAIL);
		expect(message).not.toMatch(
			/then stale hobo-ci-deps and hobo-ci-worker tags/u,
		);
		expect(message).not.toMatch(/builder cache capped at/u);
		expect(images.get("hobo-cli:candidate")).toBe("cli");
	});

	it("fails closed when a previously short path cannot be re-sampled after prune", () => {
		const images = taggedImages();
		const seen = new Map<string, number>();
		let returned = false;
		let thrown: unknown;
		try {
			invoke(
				(path) => {
					const count = (seen.get(path) ?? 0) + 1;
					seen.set(path, count);
					if (count === 1) return 4 * GIB;
					throw new Error("df timeout");
				},
				{ CI: "1" },
				trackingDocker(images),
			);
			returned = true;
		} catch (error) {
			thrown = error;
		}
		expect(returned).toBe(false);
		expect(thrown).toBeInstanceOf(Error);
		const message = thrown instanceof Error ? thrown.message : "";
		expect(message).toMatch(/release OCI build refused/u);
		expect(message).toMatch(/dockerRoot=\/var\/lib\/docker/u);
		expect(message).toMatch(/workspace=\/job/u);
		expect(message).toMatch(/available=4294967296 \(4 GiB\)/u);
		expect(message).toMatch(/do not continue the build/u);
		expect(message).toMatch(LIST_FAILED_OR_EMPTY);
		expect(message).not.toMatch(
			/then stale hobo-ci-deps and hobo-ci-worker tags/u,
		);
		expect(message).not.toMatch(/headroom recovered/u);
		expect(images.get("hobo-cli:candidate")).toBe("cli");
	});

	it("fails closed when a path that recovered after the dangling prune cannot be re-sampled after the toolchain prune", () => {
		const images = taggedImages();
		const seen = new Map<string, number>();
		let thrown: unknown;
		try {
			invoke(
				(path) => {
					const count = (seen.get(path) ?? 0) + 1;
					seen.set(path, count);
					if (path === DOCKER_ROOT) return count >= 3 ? 20 * GIB : 4 * GIB;
					if (count === 1) return 4 * GIB;
					if (count === 2) return 20 * GIB;
					throw new Error("df timeout");
				},
				{ CI: "1" },
				trackingDocker(images),
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		const message = thrown instanceof Error ? thrown.message : "";
		expect(message).toMatch(/release OCI build refused/u);
		expect(message).toMatch(/workspace=\/job/u);
		expect(images.get("hobo-cli:candidate")).toBe("cli");
	});

	it("leaves stale toolchain images in place when the dangling prune restores headroom", () => {
		const images = taggedImages();
		const staleDeps =
			"ghcr.io/hobo-labs/hobo/hobo-ci-deps:v083fbd5393f3-aaaaaaaaaaaaaaaa";
		const staleWorker = "hobo-ci-worker:v083fbd5393f3";
		images.set(staleDeps, "old-deps");
		images.set(staleWorker, "old-worker");
		const result = invoke(
			lowThenHigh(),
			{
				CI: "1",
				HOBO_CI_WORKER_IMAGE_REF:
					"ghcr.io/acme/app/hobo-ci-worker:v111111111111",
			},
			trackingDocker(images),
		);
		expect(commands(result.docker)).toEqual(SAFE_PRUNE);
		expect(commands(result.docker).join("\n")).not.toMatch(/image ls/u);
		expect(commands(result.docker).join("\n")).not.toMatch(/image rm/u);
		expect(images.get(staleDeps)).toBe("old-deps");
		expect(images.get(staleWorker)).toBe("old-worker");
		expect(images.get(TOOLCHAIN)).toBe("toolchain");
		expect(result.logs.join("\n")).toMatch(
			/pruning dangling images, then stale hobo-ci-deps and hobo-ci-worker images if the docker data root stays short/u,
		);
		expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
	});

	it("removes stale deps and worker images only after dangling prune stays low, and keeps the current key", () => {
		const currentKey = "v111111111111";
		const staleKey = "v083fbd5393f3";
		const currentId = `sha256:${"ab".repeat(32)}`;
		const depsCurrentId = `sha256:${"bb".repeat(32)}`;
		const staleDepsId = `sha256:${"cd".repeat(32)}`;
		const staleWorkerId = `sha256:${"da".repeat(32)}`;
		const floatingLatestId = `sha256:${"ee".repeat(32)}`;
		const requiredId = `sha256:${"ef".repeat(32)}`;
		const danglingId = `sha256:${"11".repeat(32)}`;
		const shortDanglingId = "abcdef123456";
		const invalidDanglingId = "sha256:stale-worker";
		const sharedWithCli = `sha256:${"55".repeat(32)}`;
		const digestRef = `ghcr.io/hobo-labs/hobo/hobo-ci-worker@sha256:${"99".repeat(32)}`;
		const requiredRef = `ghcr.io/hobo-labs/hobo/hobo-ci-worker:pr-9-${staleKey}`;
		const images: CatalogImage[] = [
			{
				repository: "ghcr.io/hobo-labs/hobo/hobo-ci-worker",
				tag: "<none>",
				id: danglingId,
			},
			{ repository: "hobo-ci-worker", tag: "<none>", id: shortDanglingId },
			{ repository: "hobo-ci-worker", tag: "<none>", id: invalidDanglingId },
			{ repository: "hobo-ci-worker", tag: "<none>", id: currentId },
			{ repository: "hobo-ci-worker", tag: "<none>", id: floatingLatestId },
			{ repository: "hobo-ci-worker", tag: "<none>", id: sharedWithCli },
			{
				repository: "ghcr.io/hobo-labs/hobo/hobo-ci-deps",
				tag: `${staleKey}-aaaaaaaaaaaaaaaa`,
				id: staleDepsId,
			},
			{
				repository: "ghcr.io/hobo-labs/hobo/hobo-ci-deps",
				tag: `${currentKey}-bbbbbbbbbbbbbbbb`,
				id: depsCurrentId,
			},
			{ repository: "hobo-ci-deps", tag: "local", id: depsCurrentId },
			{ repository: "hobo-ci-deps", tag: "latest", id: floatingLatestId },
			{ repository: "hobo-ci-deps", tag: "ancient", id: floatingLatestId },
			{ repository: "hobo-ci-worker", tag: staleKey, id: staleWorkerId },
			{
				repository: "ghcr.io/hobo-labs/hobo/hobo-ci-worker",
				tag: currentKey,
				id: currentId,
			},
			{ repository: "hobo-ci-worker", tag: "local", id: currentId },
			{ repository: "hobo-ci-worker", tag: "latest", id: floatingLatestId },
			{
				repository: "hobo-ci-deps-fetch",
				tag: "old",
				id: `sha256:${"22".repeat(32)}`,
			},
			{ repository: "hobo-cli", tag: "candidate", id: sharedWithCli },
			{
				repository: "ghcr.io/hobo-labs/hobo/hobo-ci-worker",
				tag: `pr-9-${staleKey}`,
				id: requiredId,
			},
			{ repository: "hobo-ci-worker", tag: "custom", id: requiredId },
			{
				repository: "other-job",
				tag: "prepared",
				id: `sha256:${"44".repeat(32)}`,
			},
		];
		const result = invoke(
			lowUntilThirdSample(),
			{ CI: "1", HOBO_CI_WORKER_IMAGE_REF: digestRef },
			catalogDocker(images, {
				inspectIds: new Map([[digestRef, currentId]]),
			}),
			true,
			[requiredRef],
		);
		expect(
			commands(result.docker).filter((command) =>
				command.startsWith("image rm"),
			),
		).toEqual([
			`image rm --no-prune ghcr.io/hobo-labs/hobo/hobo-ci-deps:${staleKey}-aaaaaaaaaaaaaaaa`,
			`image rm --no-prune hobo-ci-worker:${staleKey}`,
			`image rm --no-prune ${danglingId}`,
			`image rm --no-prune ${shortDanglingId}`,
		]);
		expect(commands(result.docker)).toContain(TOOLCHAIN_LS);
		expect(commands(result.docker).join("\n")).not.toMatch(
			/builder prune|volume prune|--all| -a |image rm -f|image rm --force/u,
		);
		expect(commands(result.docker).join("\n")).not.toContain(invalidDanglingId);
		expect(result.warnings.join("\n")).toMatch(
			/skipped unsafe toolchain image ref/u,
		);
		for (const args of result.docker.filter((command) => command[1] === "rm")) {
			expect(args[0]).toBe("image");
			expect(args[1]).toBe("rm");
			expect(args[2]).toBe("--no-prune");
			expect(args).toHaveLength(4);
			expect(args.includes("-f") || args.includes("--force")).toBe(false);
		}
		expect(
			hasTag(
				images,
				"ghcr.io/hobo-labs/hobo/hobo-ci-deps",
				`${currentKey}-bbbbbbbbbbbbbbbb`,
			),
		).toBe(true);
		expect(hasTag(images, "hobo-ci-deps", "local")).toBe(true);
		expect(hasTag(images, "hobo-ci-deps", "latest")).toBe(true);
		expect(hasTag(images, "hobo-ci-deps", "ancient")).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "latest")).toBe(true);
		expect(
			hasTag(images, "ghcr.io/hobo-labs/hobo/hobo-ci-worker", currentKey),
		).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "local")).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "<none>")).toBe(true);
		expect(
			hasTag(
				images,
				"ghcr.io/hobo-labs/hobo/hobo-ci-worker",
				`pr-9-${staleKey}`,
			),
		).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "custom")).toBe(true);
		expect(hasTag(images, "hobo-ci-deps-fetch", "old")).toBe(true);
		expect(hasTag(images, "hobo-cli", "candidate")).toBe(true);
		expect(hasTag(images, "other-job", "prepared")).toBe(true);
		expect(commands(result.docker).join("\n")).not.toContain(
			`image rm --no-prune ${sharedWithCli}`,
		);
		expect(commands(result.docker).join("\n")).not.toContain(
			`image rm --no-prune ${floatingLatestId}`,
		);
		expect(commands(result.docker).join("\n")).not.toMatch(
			/image rm --no-prune \S+:(?:local|latest)\b/u,
		);
		expect(hasTag(images, "hobo-ci-worker", staleKey)).toBe(false);
		expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
		expect(result.logs.join("\n") + result.warnings.join("\n")).not.toContain(
			digestRef,
		);
		expect(result.thrown).toBeUndefined();
	});

	it("keeps the toolchain image the build selected even when its tag is not the current content key", () => {
		const images: CatalogImage[] = [
			{
				repository: "hobo-ci-worker",
				tag: "v111111111111",
				id: "sha256:current-worker",
			},
			{
				repository: "hobo-ci-worker",
				tag: "v083fbd5393f3",
				id: "sha256:selected-worker",
			},
			{
				repository: "hobo-ci-worker",
				tag: "v222222222222",
				id: "sha256:stale-worker",
			},
			{ repository: "hobo-cli", tag: "candidate", id: "sha256:cli" },
		];
		invoke(
			lowUntilThirdSample(),
			{
				CI: "1",
				HOBO_CI_WORKER_IMAGE_REF:
					"ghcr.io/acme/app/hobo-ci-worker:v111111111111",
			},
			catalogDocker(images),
			true,
			[],
			"/work",
			false,
			["hobo-ci-worker:v083fbd5393f3"],
		);
		expect(hasTag(images, "hobo-ci-worker", "v083fbd5393f3")).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "v111111111111")).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "v222222222222")).toBe(false);
	});

	it("removes nothing when the supplied worker ref cannot be resolved to an image id", () => {
		const images: CatalogImage[] = [
			{
				repository: "hobo-ci-worker",
				tag: "v083fbd5393f3",
				id: "sha256:stale-worker",
			},
			{ repository: "hobo-cli", tag: "candidate", id: "sha256:cli" },
		];
		const result = invoke(
			() => 4 * GIB,
			{
				CI: "1",
				HOBO_CI_WORKER_IMAGE_REF:
					"ghcr.io/acme/app/hobo-ci-worker@sha256:0000000000000000000000000000000000000000000000000000000000000000",
			},
			catalogDocker(images),
			true,
			[],
			"/work",
			false,
		);
		expect(result.thrown).toBeInstanceOf(Error);
		expect(commands(result.docker).join("\n")).not.toMatch(/image rm/u);
		expect(hasTag(images, "hobo-ci-worker", "v083fbd5393f3")).toBe(true);
	});

	it("warns and continues when a stale image rm fails, then still refuses if headroom stays low", () => {
		const staleWorker = "hobo-ci-worker:v083fbd5393f3";
		const staleDeps = "hobo-ci-deps:v083fbd5393f3-aaaaaaaaaaaaaaaa";
		const images: CatalogImage[] = [
			{
				repository: "hobo-ci-worker",
				tag: "v083fbd5393f3",
				id: "sha256:stale-worker",
			},
			{
				repository: "hobo-ci-deps",
				tag: "v083fbd5393f3-aaaaaaaaaaaaaaaa",
				id: "sha256:stale-deps",
			},
			{ repository: "hobo-cli", tag: "candidate", id: "sha256:cli" },
			{
				repository: "hobo-ci-worker",
				tag: "v111111111111",
				id: "sha256:current-worker",
			},
		];
		const result = invoke(
			() => 4 * GIB,
			{
				CI: "1",
				HOBO_CI_WORKER_IMAGE_REF:
					"ghcr.io/acme/app/hobo-ci-worker:v111111111111",
			},
			catalogDocker(images, { failRm: new Set([staleWorker]) }),
			true,
			[],
			"/work",
			false,
		);
		expect(result.thrown).toBeInstanceOf(Error);
		const message = result.thrown instanceof Error ? result.thrown.message : "";
		expect(message).toMatch(/release OCI build refused/u);
		expect(message).toMatch(
			/stale hobo-ci-deps and hobo-ci-worker tags removed 1, refused 1/u,
		);
		expect(message).toMatch(SAFE_PRUNE_TAIL);
		expect(message).not.toMatch(/not attempted/u);
		expect(message).toMatch(/available=4294967296 \(4 GiB\)/u);
		expect(result.warnings.join("\n")).toMatch(
			new RegExp(`stale toolchain image rm failed ref=${staleWorker}`, "u"),
		);
		expect(result.warnings.join("\n")).toMatch(/image is in use/u);
		expect(hasTag(images, "hobo-ci-worker", "v083fbd5393f3")).toBe(true);
		expect(
			hasTag(images, "hobo-ci-deps", "v083fbd5393f3-aaaaaaaaaaaaaaaa"),
		).toBe(false);
		expect(hasTag(images, "hobo-cli", "candidate")).toBe(true);
		expect(commands(result.docker)).toContain(
			`image rm --no-prune ${staleDeps}`,
		);
		expect(result.logs.join("\n")).not.toMatch(/headroom recovered/u);
		expect(result.logs.join("\n")).toMatch(
			/stale toolchain prune removed=1 refused=1/u,
		);
		expect(
			`${result.logs.join("\n")}\n${result.warnings.join("\n")}`,
		).not.toContain("ghcr.io/acme/app/hobo-ci-worker:v111111111111");
	});

	it("does not remove toolchain images when the content key cannot be resolved", () => {
		const images: CatalogImage[] = [
			{
				repository: "hobo-ci-worker",
				tag: "v083fbd5393f3",
				id: "sha256:stale-worker",
			},
			{
				repository: "hobo-ci-deps",
				tag: "v083fbd5393f3-aaaaaaaaaaaaaaaa",
				id: "sha256:stale-deps",
			},
		];
		const result = invoke(
			() => 4 * GIB,
			{ CI: "1" },
			catalogDocker(images),
			true,
			[],
			"/work",
			false,
		);
		expect(result.thrown).toBeInstanceOf(Error);
		expect(result.thrown instanceof Error ? result.thrown.message : "").toMatch(
			KEY_UNRESOLVED,
		);
		expect(result.warnings.join("\n")).toMatch(
			/current toolchain content key unavailable/u,
		);
		expect(commands(result.docker).join("\n")).not.toMatch(/image rm/u);
		expect(result.logs.join("\n")).not.toMatch(
			/stale toolchain prune removed/u,
		);
		expect(hasTag(images, "hobo-ci-worker", "v083fbd5393f3")).toBe(true);
		expect(
			hasTag(images, "hobo-ci-deps", "v083fbd5393f3-aaaaaaaaaaaaaaaa"),
		).toBe(true);
	});

	it("warns when the image list fails and still refuses a short disk", () => {
		const images: CatalogImage[] = [
			{
				repository: "hobo-ci-worker",
				tag: "v083fbd5393f3",
				id: "sha256:stale",
			},
		];
		const result = invoke(
			() => 4 * GIB,
			{ CI: "1" },
			catalogDocker(images, { failList: true }),
			true,
			[],
			"/work",
			false,
		);
		expect(result.thrown).toBeInstanceOf(Error);
		expect(result.thrown instanceof Error ? result.thrown.message : "").toMatch(
			LIST_FAILED_OR_EMPTY,
		);
		expect(result.warnings.join("\n")).toMatch(
			/toolchain image list failed: ls failed/u,
		);
		expect(result.warnings.join("\n")).not.toMatch(
			/toolchain image list empty/u,
		);
		expect(commands(result.docker).join("\n")).not.toMatch(/image rm/u);
		expect(result.logs.join("\n")).not.toMatch(
			/stale toolchain prune removed/u,
		);
		expect(hasTag(images, "hobo-ci-worker", "v083fbd5393f3")).toBe(true);
	});

	it("warns when the toolchain image list is empty and does not claim the prune ran", () => {
		const env = {
			CI: "1",
			HOBO_CI_WORKER_IMAGE_REF: "ghcr.io/acme/app/hobo-ci-worker:v111111111111",
		};
		const empty = invoke(
			() => 4 * GIB,
			env,
			catalogDocker([]),
			true,
			[],
			"/work",
			false,
		);
		expect(empty.thrown).toBeInstanceOf(Error);
		const emptyMessage =
			empty.thrown instanceof Error ? empty.thrown.message : "";
		expect(emptyMessage).toMatch(LIST_FAILED_OR_EMPTY);
		expect(emptyMessage).not.toMatch(
			/then stale hobo-ci-deps and hobo-ci-worker tags/u,
		);
		expect(empty.warnings.join("\n")).toMatch(/toolchain image list empty/u);
		expect(empty.logs.join("\n")).not.toMatch(/stale toolchain prune removed/u);
		expect(commands(empty.docker)).toContain(TOOLCHAIN_LS);
		expect(commands(empty.docker).join("\n")).not.toMatch(/image rm/u);

		const malformedOnly = invoke(
			() => 4 * GIB,
			env,
			(args) => {
				if (args[0] === "info") return ok(`${DOCKER_ROOT}\n`);
				if (args[0] === "image" && args[1] === "ls") {
					return ok("not-json\n{broken\n");
				}
				return ok();
			},
			true,
			[],
			"/work",
			false,
		);
		expect(malformedOnly.warnings.join("\n")).toMatch(
			/toolchain image list empty/u,
		);
		expect(
			malformedOnly.thrown instanceof Error ? malformedOnly.thrown.message : "",
		).toMatch(LIST_FAILED_OR_EMPTY);
		expect(malformedOnly.logs.join("\n")).not.toMatch(
			/stale toolchain prune removed/u,
		);
	});

	it("skips malformed toolchain image rows and still removes parsed stale tags", () => {
		const currentKey = "v111111111111";
		const staleId = `sha256:${"cd".repeat(32)}`;
		const currentId = `sha256:${"ab".repeat(32)}`;
		const images: CatalogImage[] = [
			{
				repository: "hobo-ci-worker",
				tag: "v083fbd5393f3",
				id: staleId,
			},
			{ repository: "hobo-ci-worker", tag: currentKey, id: currentId },
			{ repository: "hobo-ci-worker", tag: "local", id: currentId },
		];
		const base = catalogDocker(images);
		const result = invoke(
			lowUntilThirdSample(),
			{
				CI: "1",
				HOBO_CI_WORKER_IMAGE_REF: `ghcr.io/acme/app/hobo-ci-worker:${currentKey}`,
			},
			(args) => {
				if (args[0] === "image" && args[1] === "ls") {
					return ok(
						[
							"not-a-row",
							"{broken",
							"hobo-ci-worker",
							"too many fields in this row",
							catalogLines(images),
						].join("\n"),
					);
				}
				return base(args);
			},
		);
		expect(hasTag(images, "hobo-ci-worker", "v083fbd5393f3")).toBe(false);
		expect(hasTag(images, "hobo-ci-worker", currentKey)).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "local")).toBe(true);
		expect(result.warnings.join("\n")).not.toMatch(
			/toolchain image list empty/u,
		);
		expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
		expect(result.thrown).toBeUndefined();
	});

	it("logs an unavailable docker data root sample instead of headroom", () => {
		const images: CatalogImage[] = [
			{
				repository: "hobo-ci-worker",
				tag: "v083fbd5393f3",
				id: "sha256:stale",
			},
		];
		const result = invoke(
			(path) => {
				if (path === DOCKER_ROOT) throw new Error("permission denied");
				return 4 * GIB;
			},
			{
				CI: "1",
				HOBO_CI_WORKER_IMAGE_REF:
					"ghcr.io/acme/app/hobo-ci-worker:v111111111111",
			},
			catalogDocker(images),
			true,
			[],
			"/work",
			false,
		);
		expect(result.thrown).toBeInstanceOf(Error);
		const message = result.thrown instanceof Error ? result.thrown.message : "";
		expect(message).toMatch(ROOT_SAMPLE_UNAVAILABLE);
		expect(message).toMatch(/workspace=\/job/u);
		expect(message).not.toMatch(/dockerRoot=\/var\/lib\/docker/u);
		expect(result.logs.join("\n")).toMatch(
			/docker data root sample unavailable; leaving stale hobo-ci-deps and hobo-ci-worker tags in place/u,
		);
		expect(result.logs.join("\n")).not.toMatch(
			/docker data root has headroom/u,
		);
		expect(commands(result.docker)).not.toContain(TOOLCHAIN_LS);
		expect(hasTag(images, "hobo-ci-worker", "v083fbd5393f3")).toBe(true);
		expect(result.warnings.join("\n")).toMatch(
			/df sample failed path=\/var\/lib\/docker: permission denied/u,
		);
	});

	it("keeps the checkout worker key when HOBO_CI_WORKER_IMAGE_REF is unset", () => {
		const currentKey = ciRunnerImageVersion(root);
		expect(currentKey).toMatch(/^v[0-9a-f]{12}$/u);
		const staleKey =
			currentKey === "v083fbd5393f3" ? "v111111111111" : "v083fbd5393f3";
		const currentId = `sha256:${"ab".repeat(32)}`;
		const depsCurrentId = `sha256:${"bb".repeat(32)}`;
		const staleId = `sha256:${"cd".repeat(32)}`;
		const floatingLatestId = `sha256:${"ee".repeat(32)}`;
		const images: CatalogImage[] = [
			{ repository: "hobo-ci-worker", tag: currentKey, id: currentId },
			{ repository: "hobo-ci-worker", tag: "local", id: currentId },
			{ repository: "hobo-ci-worker", tag: staleKey, id: staleId },
			{ repository: "hobo-ci-worker", tag: "latest", id: floatingLatestId },
			{ repository: "hobo-ci-deps", tag: "local", id: depsCurrentId },
			{ repository: "hobo-ci-deps", tag: "latest", id: floatingLatestId },
			{
				repository: "ghcr.io/hobo-labs/hobo/hobo-ci-deps",
				tag: `${currentKey}-bbbbbbbbbbbbbbbb`,
				id: depsCurrentId,
			},
			{
				repository: "hobo-ci-deps",
				tag: `${staleKey}-aaaaaaaaaaaaaaaa`,
				id: staleId,
			},
			{ repository: "hobo-cli", tag: "candidate", id: "sha256:cli" },
		];
		const result = invoke(
			lowUntilThirdSample(),
			{ CI: "1" },
			catalogDocker(images),
			true,
			[],
			root,
		);
		expect(hasTag(images, "hobo-ci-worker", currentKey)).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "local")).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "latest")).toBe(true);
		expect(hasTag(images, "hobo-ci-deps", "local")).toBe(true);
		expect(hasTag(images, "hobo-ci-deps", "latest")).toBe(true);
		expect(
			hasTag(
				images,
				"ghcr.io/hobo-labs/hobo/hobo-ci-deps",
				`${currentKey}-bbbbbbbbbbbbbbbb`,
			),
		).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", staleKey)).toBe(false);
		expect(hasTag(images, "hobo-ci-deps", `${staleKey}-aaaaaaaaaaaaaaaa`)).toBe(
			false,
		);
		expect(commands(result.docker).join("\n")).not.toMatch(
			/image rm --no-prune \S+:(?:local|latest)\b/u,
		);
		expect(hasTag(images, "hobo-cli", "candidate")).toBe(true);
		expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
		expect(result.logs.join("\n")).not.toMatch(/HOBO_CI_WORKER_IMAGE_REF/u);
	});

	it("skips stale toolchain prune when only the workspace filesystem is short", () => {
		const staleKey = "v083fbd5393f3";
		const staleId = `sha256:${"cd".repeat(32)}`;
		const localId = `sha256:${"ee".repeat(32)}`;
		const images: CatalogImage[] = [
			{
				repository: "hobo-ci-deps",
				tag: `${staleKey}-aaaaaaaaaaaaaaaa`,
				id: staleId,
			},
			{ repository: "hobo-ci-worker", tag: staleKey, id: staleId },
			{ repository: "hobo-ci-deps", tag: "local", id: localId },
			{ repository: "hobo-ci-worker", tag: "latest", id: localId },
		];
		const result = invoke(
			(path) => (path === WORKSPACE ? 4 * GIB : 20 * GIB),
			{
				CI: "1",
				HOBO_CI_WORKER_IMAGE_REF:
					"ghcr.io/acme/app/hobo-ci-worker:v111111111111",
			},
			catalogDocker(images),
			true,
			[],
			"/work",
			false,
		);
		expect(result.thrown).toBeInstanceOf(Error);
		const message = result.thrown instanceof Error ? result.thrown.message : "";
		expect(message).toMatch(/workspace=\/job/u);
		expect(message).not.toMatch(/dockerRoot=\/var\/lib\/docker/u);
		expect(message).toMatch(ROOT_HEADROOM_SKIP);
		expect(message).toMatch(SAFE_PRUNE_TAIL);
		expect(message).not.toMatch(/docker data root sample unavailable/u);
		expect(commands(result.docker)).not.toContain(TOOLCHAIN_LS);
		expect(commands(result.docker).join("\n")).not.toMatch(/image rm/u);
		expect(hasTag(images, "hobo-ci-deps", `${staleKey}-aaaaaaaaaaaaaaaa`)).toBe(
			true,
		);
		expect(hasTag(images, "hobo-ci-worker", staleKey)).toBe(true);
		expect(hasTag(images, "hobo-ci-deps", "local")).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "latest")).toBe(true);
		expect(result.logs.join("\n")).toMatch(
			/docker data root has headroom; leaving stale hobo-ci-deps and hobo-ci-worker tags in place/u,
		);
	});

	it("removes stale toolchain images when only the docker data root stays short", () => {
		const currentKey = "v111111111111";
		const staleKey = "v083fbd5393f3";
		const danglingId = `sha256:${"11".repeat(32)}`;
		const localId = `sha256:${"ee".repeat(32)}`;
		const images: CatalogImage[] = [
			{ repository: "hobo-ci-worker", tag: "<none>", id: danglingId },
			{
				repository: "hobo-ci-deps",
				tag: `${staleKey}-aaaaaaaaaaaaaaaa`,
				id: `sha256:${"cd".repeat(32)}`,
			},
			{
				repository: "hobo-ci-worker",
				tag: staleKey,
				id: `sha256:${"da".repeat(32)}`,
			},
			{ repository: "hobo-ci-deps", tag: "local", id: localId },
			{ repository: "hobo-ci-worker", tag: "latest", id: localId },
			{
				repository: "hobo-ci-worker",
				tag: currentKey,
				id: `sha256:${"ab".repeat(32)}`,
			},
		];
		let dockerSamples = 0;
		const result = invoke(
			(path) => {
				if (path !== DOCKER_ROOT) return 20 * GIB;
				dockerSamples += 1;
				return dockerSamples >= 3 ? 20 * GIB : 4 * GIB;
			},
			{
				CI: "1",
				HOBO_CI_WORKER_IMAGE_REF: `ghcr.io/acme/app/hobo-ci-worker:${currentKey}`,
			},
			catalogDocker(images),
		);
		expect(
			commands(result.docker).filter((command) =>
				command.startsWith("image rm"),
			),
		).toEqual([
			`image rm --no-prune hobo-ci-deps:${staleKey}-aaaaaaaaaaaaaaaa`,
			`image rm --no-prune hobo-ci-worker:${staleKey}`,
			`image rm --no-prune ${danglingId}`,
		]);
		expect(commands(result.docker)).toContain(TOOLCHAIN_LS);
		expect(hasTag(images, "hobo-ci-deps", "local")).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "latest")).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", currentKey)).toBe(true);
		expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
		expect(result.logs.join("\n")).not.toMatch(
			/leaving stale hobo-ci-deps and hobo-ci-worker tags in place/u,
		);
		expect(result.thrown).toBeUndefined();
	});

	it("prefers an exact ref over an earlier suffix match when protecting the content key", () => {
		const currentKey = "v111111111111";
		const staleKey = "v083fbd5393f3";
		const exactId = `sha256:${"a1".repeat(32)}`;
		const suffixId = `sha256:${"b2".repeat(32)}`;
		const depsCurrentId = `sha256:${"d4".repeat(32)}`;
		const staleDepsId = `sha256:${"c3".repeat(32)}`;
		const localId = `sha256:${"e5".repeat(32)}`;
		const workerRef = "ghcr.io/hobo-labs/hobo/hobo-ci-worker:pinned";
		const images: CatalogImage[] = [
			{ repository: "hobo-ci-worker", tag: staleKey, id: suffixId },
			{ repository: "hobo-ci-worker", tag: "pinned", id: suffixId },
			{
				repository: "ghcr.io/hobo-labs/hobo/hobo-ci-worker",
				tag: "pinned",
				id: exactId,
			},
			{
				repository: "ghcr.io/hobo-labs/hobo/hobo-ci-worker",
				tag: currentKey,
				id: exactId,
			},
			{
				repository: "ghcr.io/hobo-labs/hobo/hobo-ci-deps",
				tag: `${currentKey}-bbbbbbbbbbbbbbbb`,
				id: depsCurrentId,
			},
			{
				repository: "hobo-ci-deps",
				tag: `${staleKey}-aaaaaaaaaaaaaaaa`,
				id: staleDepsId,
			},
			{ repository: "hobo-ci-worker", tag: "local", id: localId },
			{ repository: "hobo-ci-worker", tag: "latest", id: localId },
			{ repository: "hobo-ci-deps", tag: "local", id: localId },
			{ repository: "hobo-ci-deps", tag: "latest", id: localId },
		];
		const result = invoke(
			lowUntilThirdSample(),
			{ CI: "1", HOBO_CI_WORKER_IMAGE_REF: workerRef },
			catalogDocker(images),
		);
		expect(commands(result.docker).join("\n")).not.toContain(
			`image inspect --format {{.Id}} ${workerRef}`,
		);
		expect(
			hasTag(images, "ghcr.io/hobo-labs/hobo/hobo-ci-worker", currentKey),
		).toBe(true);
		expect(
			hasTag(
				images,
				"ghcr.io/hobo-labs/hobo/hobo-ci-deps",
				`${currentKey}-bbbbbbbbbbbbbbbb`,
			),
		).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", staleKey)).toBe(false);
		expect(hasTag(images, "hobo-ci-deps", `${staleKey}-aaaaaaaaaaaaaaaa`)).toBe(
			false,
		);
		expect(hasTag(images, "hobo-ci-worker", "pinned")).toBe(true);
		expect(
			hasTag(images, "ghcr.io/hobo-labs/hobo/hobo-ci-worker", "pinned"),
		).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "local")).toBe(true);
		expect(hasTag(images, "hobo-ci-deps", "latest")).toBe(true);
		expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
	});

	it("protects every ambiguous listed id and the inspected id", () => {
		const currentKey = "v111111111111";
		const otherKey = "v083fbd5393f3";
		const unrelatedKey = "v222222222222";
		const idA = `sha256:${"a1".repeat(32)}`;
		const idB = `sha256:${"b2".repeat(32)}`;
		const idC = `sha256:${"c3".repeat(32)}`;
		const localId = `sha256:${"e5".repeat(32)}`;
		const workerRef = "ghcr.io/org/team/hobo-ci-worker:pinned";
		const images: CatalogImage[] = [
			{ repository: "hobo-ci-worker", tag: "<none>", id: idC },
			{ repository: "hobo-ci-worker", tag: "<none>", id: idB },
			{ repository: "team/hobo-ci-worker", tag: "pinned", id: idA },
			{ repository: "team/hobo-ci-worker", tag: currentKey, id: idA },
			{ repository: "hobo-ci-worker", tag: "pinned", id: idB },
			{ repository: "hobo-ci-worker", tag: otherKey, id: idB },
			{
				repository: "hobo-ci-worker",
				tag: unrelatedKey,
				id: `sha256:${"f6".repeat(32)}`,
			},
			{
				repository: "hobo-ci-deps",
				tag: `${currentKey}-bbbbbbbbbbbbbbbb`,
				id: `sha256:${"d4".repeat(32)}`,
			},
			{
				repository: "hobo-ci-deps",
				tag: `${otherKey}-aaaaaaaaaaaaaaaa`,
				id: `sha256:${"d5".repeat(32)}`,
			},
			{
				repository: "hobo-ci-deps",
				tag: `${unrelatedKey}-cccccccccccccccc`,
				id: `sha256:${"d6".repeat(32)}`,
			},
			{ repository: "hobo-ci-worker", tag: "local", id: localId },
			{ repository: "hobo-ci-deps", tag: "latest", id: localId },
		];
		const result = invoke(
			lowUntilThirdSample(),
			{ CI: "1", HOBO_CI_WORKER_IMAGE_REF: workerRef },
			catalogDocker(images, { inspectIds: new Map([[workerRef, idC]]) }),
		);
		expect(commands(result.docker)).toContain(
			`image inspect --format {{.Id}} ${workerRef}`,
		);
		expect(hasTag(images, "team/hobo-ci-worker", currentKey)).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", otherKey)).toBe(true);
		expect(hasTag(images, "hobo-ci-worker", "<none>")).toBe(true);
		expect(images.some((image) => image.id === idC)).toBe(true);
		expect(images.some((image) => image.id === idB)).toBe(true);
		expect(
			hasTag(images, "hobo-ci-deps", `${currentKey}-bbbbbbbbbbbbbbbb`),
		).toBe(true);
		expect(hasTag(images, "hobo-ci-deps", `${otherKey}-aaaaaaaaaaaaaaaa`)).toBe(
			true,
		);
		expect(hasTag(images, "hobo-ci-worker", unrelatedKey)).toBe(false);
		expect(
			hasTag(images, "hobo-ci-deps", `${unrelatedKey}-cccccccccccccccc`),
		).toBe(false);
		expect(hasTag(images, "hobo-ci-worker", "local")).toBe(true);
		expect(hasTag(images, "hobo-ci-deps", "latest")).toBe(true);
		expect(commands(result.docker).join("\n")).not.toContain(
			"image rm --no-prune hobo-ci-worker:local",
		);
		expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
	});

	it("keeps candidate cleanup unchanged and calls the guard before build and save", () => {
		const source = readFileSync(
			join(root, "scripts/release/build-release-oci-image.mts"),
			"utf8",
		);
		expect(source).toMatch(
			/if\s*\(\s*!options\.keepCandidate[\s\S]*?\)\s*\{[\s\S]*?builder", "prune"/,
		);
		expect(source).not.toMatch(
			/keepCandidate[\s\S]{0,400}builder", "prune"[\s\S]{0,80}\}\s*\}\s*export function buildReleaseImage/s,
		);
		const chain = sourceBetween(
			source,
			"function cleanupReleaseOciBuildChain",
			"export type BuiltReleaseImage",
		);
		expect((chain.match(/builder", "prune"/g) ?? []).length).toBe(1);

		const build = sourceBetween(
			source,
			"export function buildReleaseImage",
			"export function exportReleaseOciLayout",
		);
		expect(build.indexOf("guardReleaseOciDisk(")).toBeGreaterThan(-1);
		expect(build.indexOf("ensureReleaseImageCandidate")).toBeGreaterThan(-1);
		expect(build.indexOf("ensureReleaseImageCandidate")).toBeLessThan(
			build.indexOf("guardReleaseOciDisk("),
		);
		expect(build.indexOf("stageReleaseOciApp(")).toBeGreaterThan(-1);
		expect(build.indexOf("guardReleaseOciDisk(")).toBeLessThan(
			build.indexOf("stageReleaseOciApp("),
		);
		expect(build).toMatch(
			/guardReleaseOciDisk\(\s*staging\.stagingRoot,\s*requiredImageRefs,\s*\[\s*base\s*\]\s*\)/u,
		);
		expect(build).toMatch(/keepCandidate: options\.keepCandidate === true/u);

		const exported = sourceBetween(
			source,
			"export function exportReleaseOciLayout",
			"function main(",
		);
		expect(exported.indexOf("mkdirSync(dir")).toBeGreaterThan(-1);
		expect(exported.indexOf("guardReleaseOciDisk(")).toBeGreaterThan(-1);
		expect(exported.indexOf('["save"')).toBeGreaterThan(-1);
		expect(exported.indexOf("mkdirSync(dir")).toBeLessThan(
			exported.indexOf("guardReleaseOciDisk("),
		);
		expect(exported.indexOf("guardReleaseOciDisk(")).toBeLessThan(
			exported.indexOf('["save"'),
		);
		expect(exported).toMatch(
			/guardReleaseOciDisk\(\s*dir,\s*\[\s*localTag\s*\]/u,
		);

		const main = sourceBetween(source, "function main(");
		const cleanupOnly = main.indexOf("if (cleanupOnly)");
		const buildCall = main.indexOf("buildReleaseImage({");
		expect(cleanupOnly).toBeGreaterThan(-1);
		expect(buildCall).toBeGreaterThan(cleanupOnly);
		const cleanupBranch = main.slice(cleanupOnly, buildCall);
		expect(cleanupBranch).toContain("cleanupReleaseOciBuildChain");
		expect(cleanupBranch).not.toContain("guardReleaseOciDisk");

		const service = readFileSync(
			join(root, "scripts/release/push-release-service-image.mts"),
			"utf8",
		);
		expect(service).toMatch(
			/import \{[\s\S]*?guardReleaseOciDisk,[\s\S]*?\} from "\.\/build-release-oci-image\.mts"/u,
		);
		const built = sourceBetween(
			service,
			"export function buildServiceImage",
			"async function main(",
		);
		expect(built.indexOf("guardReleaseOciDisk(")).toBeGreaterThan(-1);
		expect(built.indexOf("serviceImageBuildArgs(")).toBeGreaterThan(-1);
		expect(built.indexOf("guardReleaseOciDisk(")).toBeLessThan(
			built.indexOf("serviceImageBuildArgs("),
		);
		expect(built).toMatch(
			/guardReleaseOciDisk\(\s*staging\.stagingRoot,\s*\[\],\s*\[\s*input\.toolchain\s*\]\s*\)/u,
		);

		const guard = readFileSync(
			join(root, "scripts/lib/release-oci-disk-guard.mts"),
			"utf8",
		);
		expect(guard).toMatch(
			/runnerDiskHeadroomBytes\(\s*env\.HOBO_CI_RUNNER_DISK_HEADROOM_GB\s*,?\s*\)/u,
		);
		expect(guard).not.toMatch(/"builder",\s*"prune"/u);
		expect(guard).not.toMatch(/keep-storage/u);
		expect(guard).toMatch(/"image",\s*"prune",\s*"-f"/u);
		expect(guard).toContain('"{{.Repository}} {{.Tag}} {{.ID}}"');
		expect(guard).not.toContain("{{json .}}");
		expect(guard).toMatch(/"image",\s*"rm",\s*"--no-prune"/u);
		expect(guard).not.toMatch(/"image",\s*"rm",\s*"-f"/u);
		expect(guard).not.toMatch(/"image",\s*"rm",\s*"--force"/u);
		expect(guard).not.toMatch(/^\s*\/\//mu);
		const guardCall = sourceBetween(
			source,
			"export function guardReleaseOciDisk",
			"function resolveReleaseImageVersion",
		);
		expect(guardCall).toMatch(
			/ensureReleaseOciDiskHeadroom\(\s*process\.env,\s*root,/u,
		);
		expect(guardCall).not.toContain("process.cwd()");
		expect(guard).not.toMatch(/"volume",\s*"prune"/u);
		expect(guard).not.toMatch(/until=24h/u);
		expect(guard).not.toMatch(/"rmi"/u);
		expect(guard).not.toMatch(/--all/u);
		expect(guard).not.toMatch(/"-a"/u);
		expect(guard).not.toMatch(/HOBO_RELEASE_[A-Z0-9_]*HEADROOM/u);
	});

	it("wires runner.environment into every release step that runs the disk guard", () => {
		const workflow = readFileSync(
			join(root, ".github/workflows/release-hobo.yml"),
			"utf8",
		);
		const jobs = [
			"release-contract",
			"release-oci-build-tag",
			"release-oci-build-cli",
			"release-publish",
			"release-publish-cli",
			"release-service-images",
		];
		const runnerEnv =
			/RUNNER_ENVIRONMENT:\s*\$\{\{\s*runner\.environment\s*\}\}/u;
		for (const job of jobs) {
			const header = workflow.match(
				new RegExp(`  ${job}:\\n[\\s\\S]*?\\n    steps:\\n`, "u"),
			);
			expect(header?.[0] ?? "", job).not.toMatch(runnerEnv);
		}
		const jobStart = /^ {2}([A-Za-z0-9_-]+):\s*$/u;
		const stepStart = /^ {6}- name:/u;
		const scripts = [
			"scripts/release/build-release-oci-image.mts",
			"scripts/release/release-oci-handoff.mts",
			"scripts/release/push-release-ghcr-images.mts",
			"scripts/release/push-release-service-image.mts",
		];
		let inJobs = false;
		let currentJob = "";
		let step = "";
		for (const line of workflow.split("\n")) {
			if (/^jobs:\s*$/u.test(line)) {
				inJobs = true;
				continue;
			}
			if (!inJobs) continue;
			const header = jobStart.exec(line);
			if (header) {
				currentJob = header[1] ?? "";
				step = "";
				continue;
			}
			if (stepStart.test(line)) step = `${line}\n`;
			else step += `${line}\n`;
			if (!scripts.some((script) => line.includes(script))) continue;
			if (/^\s+-\s+["']/u.test(line)) continue;
			if (line.includes("--cleanup-only")) continue;
			expect(jobs, line.trim()).toContain(currentJob);
			expect(step, line.trim()).toMatch(runnerEnv);
		}
	});
});
