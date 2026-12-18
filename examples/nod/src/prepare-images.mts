import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { images, revision } from "./images.ts";

const tree = "3d7052b52b9cb02191b8962c8babc544a9d607dd";
const dockerfiles = {
	server: "deployment/self-host/Dockerfile",
	workspace: "Dockerfile.workspace",
	browser: "Dockerfile.browser",
} as const;

export async function prepareImages(scratch: string, offline: boolean) {
	function run(command: "git" | "docker" | "tar", ...args: string[]) {
		const result = spawnSync(command, args, {
			cwd: scratch,
			env: {
				PATH: "/usr/local/bin:/usr/bin:/bin",
				HOME: scratch,
				DOCKER_HOST: "unix:///var/run/docker.sock",
				DOCKER_CONFIG: join(scratch, "docker"),
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: args[0] === "build" ? 3_600_000 : 900_000,
		});
		if (result.status !== 0)
			throw new Error(
				`${command} ${args[0]} failed. Check disk space, connectivity and tool permissions.`,
			);
		return result.stdout.trim();
	}

	const host = run(
		"docker",
		"version",
		"--format",
		"{{.Server.Os}}/{{.Server.Arch}} {{.Server.APIVersion}}",
	);
	const version = /^linux\/amd64 1\.(\d+)$/u.exec(host)?.[1];
	if (
		!version ||
		Number(version) < 48 ||
		!/^v?2\./u.test(run("docker", "compose", "version", "--short"))
	)
		throw new Error(
			"Nod needs Linux amd64, Docker Engine 28 or newer and Compose v2.",
		);

	function inspect(image: string, built: boolean) {
		const format =
			"{{.Os}}/{{.Architecture}} {{.Id}}" +
			(built
				? ' {{index .Config.Labels "org.opencontainers.image.revision"}}'
				: "");
		const [platform, id, label] = run(
			"docker",
			"image",
			"inspect",
			"--format",
			format,
			image,
		).split(" ");
		if (
			platform !== "linux/amd64" ||
			!id ||
			!/^sha256:[a-f0-9]{64}$/u.test(id) ||
			(built && label !== revision)
		)
			throw new Error(
				`Invalid platform, revision or image identity for ${image}.`,
			);
		return id;
	}

	function dependency(image: string) {
		try {
			return inspect(image, false);
		} catch {
			if (offline)
				throw new Error(`Missing verified local dependency ${image}.`);
			run("docker", "pull", "--quiet", "--platform", "linux/amd64", image);
			return inspect(image, false);
		}
	}
	const node = dependency(images.node);
	const postgres = dependency(images.postgres);
	const inference = dependency(images.inference);

	const source = join(scratch, "src");
	if (!offline) {
		console.log("Preparing the pinned Nod source and images.");
		run("git", "init", "--quiet");
		run(
			"git",
			"fetch",
			"--quiet",
			"--depth=1",
			"--no-tags",
			"https://github.com/n8n-io/nod.git",
			revision,
		);
		if (
			run("git", "rev-parse", "FETCH_HEAD") !== revision ||
			run("git", "rev-parse", "FETCH_HEAD^{tree}") !== tree
		)
			throw new Error(
				"Nod source identity does not match the approved release.",
			);
		await mkdir(source);
		run("git", "archive", "--format=tar", "--output=nod.tar", revision);
		run(
			"tar",
			"--extract",
			"--file",
			"nod.tar",
			"--no-same-owner",
			"--directory",
			source,
		);
	}

	function application(service: keyof typeof dockerfiles) {
		const image = images[service];
		if (!offline) {
			const id = run(
				"docker",
				"build",
				"--quiet",
				"--platform",
				"linux/amd64",
				"--file",
				join(source, dockerfiles[service]),
				"--label",
				`org.opencontainers.image.revision=${revision}`,
				"--tag",
				image,
				source,
			);
			if (inspect(image, true) !== id)
				throw new Error(`Unexpected build receipt for ${image}.`);
			return id;
		}
		return inspect(image, true);
	}
	return {
		server: application("server"),
		browser: application("browser"),
		workspace: application("workspace"),
		postgres,
		runtime: node,
		ingress: node,
		"model-api": node,
		inference,
	};
}
