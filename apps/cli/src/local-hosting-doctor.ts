import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureKubectlBinary } from "@hobo-labs/platform-sdk/runtimes/oci";
import { ensureIsolatedWasmToolchain } from "@hobo-labs/platform-sdk/runtimes/wasm";
import {
	type ComponentHostKind,
	DEFAULT_COMPONENT_HOST,
	yardConfigPath,
} from "./bare-metal-yard.js";
import { describeBrokerRuntime } from "./broker-runtime.js";
import { installedHostKinds } from "./installed-runtimes.js";
import { isJsonString } from "./json.js";
import { dockerCommand } from "./local-container-engine.js";
import { fingerprint, readContainerApproval } from "./local-container-plan.js";
import { hostToRuntimeInstallId } from "./runtime-catalog.js";

async function inspectHostTools(
	kind: ComponentHostKind,
	hoboHome: string,
	env: NodeJS.ProcessEnv,
) {
	const options = { hoboHome, env, download: false };
	try {
		if (kind === "wasm") {
			const { wasmtime, jco } = await ensureIsolatedWasmToolchain(options);
			return {
				kind,
				toolsReady: true,
				wasmtime: wasmtime.version,
				jco: jco.version,
			};
		}
		if (kind === "oci") {
			const kubectl = await ensureKubectlBinary(options);
			return { kind, toolsReady: true, kubectl: kubectl.version };
		}
		return { kind, toolsReady: true };
	} catch {
		return { kind, toolsReady: false };
	}
}

async function inspectLocalContainers(
	projectDir: string,
	hoboHome: string,
	run: typeof dockerCommand,
) {
	const marker = join(projectDir, "local.compose.json");
	const checks = {
		approved: false,
		dockerReady: false,
		composeReady: false,
		imagesReady: false,
	};
	const approvalRequired = {
		status: "approval_required",
		checks,
		summary:
			"Local containers require approval for the current local.compose.json.",
		remediation: [
			"Review local.compose.json and its image IDs. Check that the selected HoBo home contains a matching owner-only approval outside the project.",
		],
	};
	try {
		if (!(await lstat(marker)).isFile()) return approvalRequired;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		return approvalRequired;
	}
	if (process.platform !== "linux")
		return {
			status: "unsupported_platform",
			checks,
			summary: "Local containers require Linux.",
			remediation: ["Use a Linux host with Docker Engine and Docker Compose."],
		};

	let images: string[];
	try {
		const { approval } = await readContainerApproval(projectDir, hoboHome);
		const raw = await readFile(marker, "utf8");
		if (fingerprint(raw) !== approval.composeSha256) return approvalRequired;
		const ids = Object.values(approval.images);
		if (!ids.every(isJsonString)) return approvalRequired;
		images = [...new Set(ids)];
		if (!images.length) return approvalRequired;
		checks.approved = true;
	} catch {
		return approvalRequired;
	}

	try {
		checks.dockerReady = Boolean(
			(await run(["version", "--format", "{{.Server.Version}}"])).trim(),
		);
		checks.composeReady =
			checks.dockerReady &&
			Boolean((await run(["compose", "version", "--short"])).trim());
		if (checks.composeReady) {
			const ids = await run([
				"image",
				"inspect",
				"--format",
				"{{.Id}}",
				...images,
			]);
			checks.imagesReady = ids === images.join("\n");
		}
	} catch {
		checks.imagesReady = false;
	}
	if (!checks.composeReady) {
		const missing = checks.dockerReady ? "Docker Compose" : "Docker Engine";
		return {
			status: "tools_missing",
			checks,
			summary: `${missing} is unavailable for local containers.`,
			remediation: [
				checks.dockerReady
					? "Install the Docker Compose plugin and verify `docker compose version`."
					: "Check that Docker Engine is running and your account can access its local socket.",
			],
		};
	}
	if (!checks.imagesReady)
		return {
			status: "images_missing",
			checks,
			summary: "The approved container images could not be verified locally.",
			remediation: [
				"Load the exact approved image IDs into the local Docker Engine before running `hobo up`.",
			],
		};
	return {
		status: "ready",
		checks,
		summary:
			"Local container approval, Docker Engine, Compose and approved images are ready.",
		remediation: [],
	};
}

export async function buildLocalHostingDoctorSection(
	hoboHome: string,
	env: NodeJS.ProcessEnv,
	projectDir: string,
	run = dockerCommand,
) {
	let state: ReturnType<typeof describeBrokerRuntime>;
	let installed: readonly ComponentHostKind[];
	try {
		state = describeBrokerRuntime(hoboHome);
		installed = installedHostKinds(hoboHome);
	} catch {
		return {
			report: {
				status: "invalid_config",
				configPath: yardConfigPath(hoboHome),
			},
			summary: "Local hosting configuration is unreadable or invalid.",
			remediation: [
				`Check yard.json, broker-runtime.json and installed-runtimes.json under ${hoboHome} before running \`hobo up\`.`,
			],
		};
	}
	const containers = await inspectLocalContainers(projectDir, hoboHome, run);
	if (containers) {
		return {
			report: {
				status: containers.status,
				configPath: state.yardConfigPath,
				config: state.yard,
				broker: state.broker,
				componentHost: "oci",
				hosts: [{ kind: "oci", toolsReady: containers.checks.composeReady }],
				localContainers: containers.checks,
			},
			summary: containers.summary,
			remediation: containers.remediation,
		};
	}
	const hosts = await Promise.all(
		installed.map((kind) => inspectHostTools(kind, hoboHome, env)),
	);
	const componentHost = state.yard?.componentHost ?? DEFAULT_COMPONENT_HOST;
	const remediation: string[] = [];
	const selected = hosts.find((host) => host.kind === componentHost);
	if (!selected) {
		remediation.push(
			`Run \`hobo add ${hostToRuntimeInstallId(componentHost)}\` to install the configured runtime.`,
		);
	}
	for (const host of hosts) {
		if (host.toolsReady) continue;
		const variable =
			host.kind === "wasm" ? "HOBO_WASMTIME_BIN" : "HOBO_KUBECTL_BIN";
		remediation.push(
			`Run \`hobo up\` to prepare ${host.kind} tools or set ${variable} to the installed executable.`,
		);
	}
	const status = !selected?.toolsReady
		? "host_not_ready"
		: !state.yard || !state.broker
			? "automatic"
			: "ready";
	const summary =
		status === "automatic"
			? "Local hosting will be configured automatically by `hobo up`."
			: status === "ready"
				? `Local hosting is configured (component host ${componentHost}).`
				: `Local component host ${componentHost} needs attention.`;
	return {
		report: {
			status,
			configPath: state.yardConfigPath,
			config: state.yard,
			broker: state.broker,
			componentHost,
			hosts,
		},
		summary,
		remediation,
	};
}
