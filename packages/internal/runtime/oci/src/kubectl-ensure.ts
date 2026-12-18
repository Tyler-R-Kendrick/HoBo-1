import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHoboHome, resolveHoboHome } from "@hobo/core/hobo-home";
import { isJsonString } from "./json.js";

export const PINNED_KUBECTL_VERSION = "1.31.0" as const;

export const PINNED_KUBECTL_SHA256 = {
	"linux/amd64":
		"7c27adc64a84d1c0cc3dcf7bf4b6e916cc00f3f576a2dbac51b318d926032437",
	"linux/arm64":
		"f42832db7d77897514639c6df38214a6d8ae1262ee34943364ec1ffaee6c009c",
	"darwin/amd64":
		"fb6e07a69acc4e16885eda55b524c13b84bfbcf78cfac8d6c378d2bad321e105",
	"darwin/arm64":
		"b7472df17a885574ed7273947a8a274c156357db21b981208e8e109b9ed4022d",
} as const satisfies Readonly<Record<string, string>>;

function releaseDigestFor(
	digests: Readonly<Record<string, string>>,
	triple: string,
): string | undefined {
	return Object.hasOwn(digests, triple) ? digests[triple] : undefined;
}

export type KubectlBinary = Readonly<{
	binPath: string;
	version: string;
	source: "env" | "tools" | "path" | "downloaded";
}>;

function toolsDir(hoboHome: string): string {
	return join(hoboHome, "tools");
}

function platformTriple(): string {
	const p = process.platform;
	const a = process.arch;
	const os = p === "darwin" ? "darwin" : p === "linux" ? "linux" : p;
	const arch = a === "x64" ? "amd64" : a === "arm64" ? "arm64" : a;
	return `${os}/${arch}`;
}

export function parseKubectlVersion(text: string): string | undefined {
	const document: { clientVersion?: { gitVersion?: string } } =
		JSON.parse(text);
	return document.clientVersion?.gitVersion;
}

function tryKubectl(bin: string): { version: string } | null {
	const r = spawnSync(bin, ["version", "--client", "--output=json"], {
		encoding: "utf8",
		timeout: 15_000,
	});
	if (r.status !== 0) {
		const plain = spawnSync(bin, ["version", "--client"], {
			encoding: "utf8",
			timeout: 15_000,
		});
		if (plain.status !== 0) return null;
		const m = (plain.stdout || plain.stderr || "").match(
			/Client Version:\s*v?(\d+\.\d+\.\d+)/i,
		);
		return m?.[1] ? { version: m[1] } : { version: "0.0.0" };
	}
	try {
		return {
			version: parseKubectlVersion(r.stdout)?.replace(/^v/, "") ?? "0.0.0",
		};
	} catch {
		return { version: "0.0.0" };
	}
}

async function downloadToFile(url: string, path: string): Promise<void> {
	const response = await fetch(url, {
		redirect: "follow",
		signal: AbortSignal.timeout(120_000),
	});
	if (!response.ok)
		throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
	writeFileSync(path, Buffer.from(await response.arrayBuffer()));
}

export async function ensureKubectlBinary(
	options: {
		readonly hoboHome: string;
		readonly env?: NodeJS.ProcessEnv;
		readonly download?: boolean;
		readonly emitProgress?: (message: string) => void;
		readonly releaseSha256?: Readonly<Record<string, string>>;
	} = { hoboHome: "" },
): Promise<KubectlBinary> {
	const env = options.env ?? process.env;
	const download = options.download ?? true;
	const emit = options.emitProgress ?? (() => {});

	const fromEnv = env.HOBO_KUBECTL_BIN;
	if (isJsonString(fromEnv) && fromEnv.length > 0) {
		const probed = tryKubectl(fromEnv);
		if (probed) {
			return { binPath: fromEnv, version: probed.version, source: "env" };
		}
	}

	const hoboHome = options.hoboHome || resolveHoboHome(env);
	const toolsPath = join(toolsDir(hoboHome), "kubectl");
	const toolsProbe = tryKubectl(toolsPath);
	if (toolsProbe) {
		return {
			binPath: toolsPath,
			version: toolsProbe.version,
			source: "tools",
		};
	}

	const pathProbe = tryKubectl("kubectl");
	if (pathProbe) {
		return { binPath: "kubectl", version: pathProbe.version, source: "path" };
	}

	if (!download) {
		throw new Error(
			`kubectl not found. Run \`hobo doctor\` for diagnostics or set HOBO_KUBECTL_BIN to the kubectl executable.`,
		);
	}

	const triple = platformTriple();
	const expectedSha256 = releaseDigestFor(
		options.releaseSha256 ?? PINNED_KUBECTL_SHA256,
		triple,
	);
	if (expectedSha256 === undefined) {
		throw new Error(
			`automatic kubectl download unsupported for ${triple}; install kubectl and set HOBO_KUBECTL_BIN`,
		);
	}
	const version = PINNED_KUBECTL_VERSION;
	const url = `https://dl.k8s.io/release/v${version}/bin/${triple}/kubectl`;
	const staging = join(
		tmpdir(),
		`hobo-kubectl-${version}-${process.pid}-${randomUUID()}`,
	);
	mkdirSync(staging, { recursive: true });
	const archivePath = join(staging, "kubectl");

	emit(
		`hobo: downloading kubectl ${version} (${triple}) into ${toolsDir(hoboHome)}`,
	);
	try {
		await downloadToFile(url, archivePath);
	} catch (error) {
		rmSync(staging, { recursive: true, force: true });
		throw new Error(
			`failed to download kubectl ${version} from ${url}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	try {
		const actualSha256 = createHash("sha256")
			.update(readFileSync(archivePath))
			.digest("hex");
		if (actualSha256 !== expectedSha256) {
			throw new Error(
				`downloaded kubectl ${version} from ${url} has sha256 ${actualSha256}, expected pinned digest ${expectedSha256}`,
			);
		}
		mkdirSync(toolsDir(ensureHoboHome(hoboHome)), { recursive: true });
		const installing = `${toolsPath}.${randomUUID()}.partial`;
		writeFileSync(installing, readFileSync(archivePath), { mode: 0o755 });
		renameSync(installing, toolsPath);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}

	const verified = tryKubectl(toolsPath);
	if (!verified) {
		throw new Error(`downloaded kubectl at ${toolsPath} failed version probe`);
	}
	emit(`hobo: kubectl ${verified.version} ready at ${toolsPath}`);
	return {
		binPath: toolsPath,
		version: verified.version,
		source: "downloaded",
	};
}

export function kubectlToolsPath(hoboHome: string): string {
	return join(toolsDir(hoboHome), "kubectl");
}

export function isKubectlPresent(
	hoboHome: string,
	env?: NodeJS.ProcessEnv,
): boolean {
	const e = env ?? process.env;
	if (isJsonString(e.HOBO_KUBECTL_BIN) && existsSync(e.HOBO_KUBECTL_BIN)) {
		return true;
	}
	if (existsSync(kubectlToolsPath(hoboHome))) return true;
	const pathProbe = tryKubectl("kubectl");
	return pathProbe !== null;
}
