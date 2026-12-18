import {
	mkdir,
	mkdtemp,
	readdir,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgv } from "@hobo/commands";
import { afterEach, expect, it, vi } from "vitest";
import { yardConfigPath } from "../src/bare-metal-yard.js";
import { createDoctorCommand } from "../src/doctor-command.js";
import { fingerprint } from "../src/local-container-plan.js";
import { buildLocalHostingDoctorSection } from "../src/local-hosting-doctor.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});
const linux = it.runIf(process.platform === "linux");
const image = `sha256:${fingerprint("image")}`;
const raw = JSON.stringify({ services: { web: { image } } });
async function fixture() {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "hobo-container-doctor-")),
	);
	roots.push(root);
	const project = join(root, "project");
	const home = join(root, "home");
	const marker = join(project, "local.compose.json");
	const directory = join(home, "local-containers");
	const file = join(directory, `${fingerprint(project)}.json`);
	await mkdir(project);
	async function approve() {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await writeFile(marker, raw);
		await writeFile(
			file,
			JSON.stringify({
				schemaVersion: "hobo.local-containers/v1",
				projectDir: project,
				composeSha256: fingerprint(raw),
				images: { web: image },
				assets: {},
				files: {},
				secrets: {},
			}),
			{ mode: 0o600 },
		);
	}
	const run = vi.fn(async (args: readonly string[]) => {
		if (args[0] === "version") return "27.4.0";
		if (args[0] === "compose") return "2.34.0";
		if (args[0] === "image") return image;
		throw new Error("Unexpected command");
	});
	const inspect = () => buildLocalHostingDoctorSection(home, {}, project, run);
	return { root, project, home, marker, approve, inspect, run };
}

it("preserves automatic first-run diagnostics without a local Compose plan", async () => {
	const { root, inspect, run } = await fixture();
	const result = await inspect();
	expect(result.report).toMatchObject({
		status: "automatic",
		componentHost: "local",
	});
	expect(result.report).not.toHaveProperty("localContainers");
	expect(run).not.toHaveBeenCalled();
	expect(await readdir(root)).toEqual(["project"]);
});

linux(
	"uses the selected project and reports missing approval without importing the Bindle or creating state",
	async () => {
		const { root, project, home, marker } = await fixture();
		await writeFile(marker, raw);
		await writeFile(
			join(project, "bindle.js"),
			"throw new Error('must not load');",
		);
		const result = await createDoctorCommand({ env: {} }).run({
			verb: "doctor",
			context: {
				cwd: root,
				projectDir: project,
				identity: null,
				clients: { readApi: "", runtime: "" },
			},
			flags: { ...parseArgv(["doctor"]).flags, home },
			args: [],
			emitProgress: () => {},
		});
		expect(result.data).toMatchObject({
			localHosting: {
				status: "approval_required",
				localContainers: { approved: false },
			},
		});
		expect(result.remediation).toContainEqual(
			expect.stringContaining("local.compose.json"),
		);
		expect(await readdir(root)).toEqual(["project"]);
	},
);

linux(
	"keeps stale approvals and invalid configuration away from Docker",
	async () => {
		const { home, marker, approve, run, inspect } = await fixture();
		await approve();
		await writeFile(marker, `${raw}\n`);
		expect((await inspect()).report.status).toBe("approval_required");
		await writeFile(marker, raw);
		await writeFile(yardConfigPath(home), "malformed");
		expect((await inspect()).report.status).toBe("invalid_config");
		expect(run).not.toHaveBeenCalled();
	},
);

linux("checks only local versions and approved image IDs", async () => {
	const { approve, inspect, run } = await fixture();
	await approve();
	expect((await inspect()).report).toMatchObject({
		status: "ready",
		componentHost: "oci",
		localContainers: {
			approved: true,
			dockerReady: true,
			composeReady: true,
			imagesReady: true,
		},
	});
	expect(run.mock.calls).toEqual([
		[["version", "--format", "{{.Server.Version}}"]],
		[["compose", "version", "--short"]],
		[["image", "inspect", "--format", "{{.Id}}", image]],
	]);
});

linux.each([
	["version", "tools_missing", "Docker Engine", 1],
	["compose", "tools_missing", "Docker Compose", 2],
	["image", "images_missing", "image IDs", 3],
] as const)(
	"stops at a failed %s check and omits private output",
	async (step, status, hint, count) => {
		const { approve, inspect, run } = await fixture();
		await approve();
		run.mockImplementation(async ([command]) => {
			if (command === step) throw new Error("private engine output");
			return "2.32.0";
		});
		const result = await inspect();
		expect(result.report.status).toBe(status);
		expect(result.remediation).toContainEqual(expect.stringContaining(hint));
		expect(run).toHaveBeenCalledTimes(count);
		expect(JSON.stringify(result)).not.toContain("private engine output");
	},
);

linux(
	"refuses a successful image inspection returning a different identity",
	async () => {
		const { approve, inspect, run } = await fixture();
		await approve();
		run.mockResolvedValue("2.32.0");
		expect((await inspect()).report.status).toBe("images_missing");
	},
);
