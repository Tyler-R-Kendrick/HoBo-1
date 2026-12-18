import { execFile } from "node:child_process";
import { z } from "zod";

type Command = Readonly<{
	program: string;
	args: readonly string[];
	signal: AbortSignal;
}>;
type Result = Readonly<{ code: number; stdout: string; stderr: string }>;
export type DesktopPlatform = Readonly<{
	platform: "darwin" | "linux" | "win32";
	arch: "arm64" | "x64";
	run: (command: Command) => Promise<Result>;
}>;
type Product = Readonly<{ id: string; version: string }>;
type Package = Readonly<{
	id: string;
	version: string;
	vendor: string;
	arch: "arm64" | "x64" | "universal";
}>;

const system = "C:\\Windows\\System32";
const sdk = z.string().regex(/^10\.0\.[0-9]{4,6}\.[0-9]{1,5}$/u);
const version = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_~-]{0,159}$/u);
const numeric = z.string().regex(/^[0-9]{1,10}(?:\.[0-9]{1,10}){0,7}$/u);
const exit = z.number().int().min(0);

export function nativePlatform(): DesktopPlatform {
	const { platform, arch } = process;
	if (
		(platform !== "darwin" && platform !== "linux" && platform !== "win32") ||
		(arch !== "arm64" && arch !== "x64")
	)
		throw new Error("No supported desktop platform is available.");
	return {
		platform,
		arch,
		run: ({ program, args, signal }) =>
			new Promise((resolve, reject) => {
				execFile(
					program,
					args,
					{
						signal,
						timeout: 180000,
						maxBuffer: 262144,
						encoding: "utf8",
						windowsHide: true,
						shell: false,
						env:
							platform === "win32"
								? {
										SystemRoot: "C:\\Windows",
										WINDIR: "C:\\Windows",
										PATH: system,
									}
								: { PATH: "/usr/bin:/usr/sbin:/bin:/sbin", LC_ALL: "C" },
					},
					(error, stdout, stderr) => {
						const parsed = exit.safeParse(error ? error.code : 0);
						if (
							!parsed.success ||
							error?.killed ||
							error?.signal ||
							signal.aborted
						)
							reject(new Error("Desktop OS operation was interrupted."));
						else resolve({ code: parsed.data, stdout, stderr });
					},
				);
			}),
	};
}

function field(text: string, key: string) {
	const values = text.split(/\r?\n/u).filter((line) => line.startsWith(key));
	const value = values[0]?.slice(key.length).trim();
	if (values.length !== 1 || !value)
		throw new Error("Incomplete native package information.");
	return value;
}

export function permitsUpgrade(current: string, requested: string) {
	if (
		!numeric.safeParse(current).success ||
		!numeric.safeParse(requested).success
	)
		return false;
	const earlier = current.split(".").map(Number);
	const next = requested.split(".").map(Number);
	for (let i = 0; i < Math.max(earlier.length, next.length); i++) {
		const from = earlier[i] ?? 0,
			to = next[i] ?? 0;
		if (from !== to) return to > from;
	}
	return false;
}

export function nativeOperations(
	host: DesktopPlatform,
	item: Package,
	signal: AbortSignal,
	sdkVersion?: string,
) {
	const { platform, arch } = host;
	const { id, version: desired, vendor } = item;
	const validId =
		platform === "win32"
			? /^\{[\dA-Fa-f]{8}-(?:[\dA-Fa-f]{4}-){3}[\dA-Fa-f]{12}\}$/u
			: platform === "linux"
				? /^[a-z0-9][a-z0-9+.-]{1,159}$/u
				: /^[A-Za-z0-9][A-Za-z0-9.-]{0,159}$/u;
	if (!validId.test(id) || !version.safeParse(desired).success)
		throw new Error("Unsupported native product identity.");
	const run = (program: string, args: readonly string[]) => {
		signal.throwIfAborted();
		return host.run({ program, args, signal });
	};
	async function checked(program: string, args: readonly string[]) {
		const result = await run(program, args);
		if (result.code !== 0)
			throw new Error("The native package failed OS verification.");
		return result.stdout;
	}
	async function verify(file: string) {
		if (platform === "darwin") {
			const report = await checked("/usr/sbin/pkgutil", [
				"--check-signature",
				file,
			]);
			if (
				!/^[A-Z0-9]{10}$/u.test(vendor) ||
				!report
					.split(/\r?\n/u)
					.some(
						(line) =>
							line.trim().startsWith("1. Developer ID Installer: ") &&
							line.trim().endsWith(` (${vendor})`),
					)
			)
				throw new Error("Developer ID Installer vendor mismatch.");
			await checked("/usr/sbin/spctl", ["--assess", "--type", "install", file]);
			await checked("/usr/bin/xcrun", ["stapler", "validate", file]);
		} else if (platform === "win32") {
			const tool = `C:\\Program Files (x86)\\Windows Kits\\10\\bin\\${sdk.parse(sdkVersion)}\\${arch}\\signtool.exe`;
			const report = await checked(tool, ["verify", "/pa", "/all", "/v", file]);
			if (
				!report
					.split(/\r?\n/u)
					.some((line) => line.trim() === `SHA1 hash: ${vendor}`) ||
				!/^[0-9A-F]{40}$/u.test(vendor)
			)
				throw new Error("Authenticode vendor mismatch.");
		} else {
			const report = await checked("/usr/bin/dpkg-deb", [
				"--field",
				file,
				"Package",
				"Version",
				"Architecture",
			]);
			const expected =
				item.arch === "universal"
					? "all"
					: arch === "arm64"
						? "arm64"
						: "amd64";
			if (
				field(report, "Package:") !== id ||
				field(report, "Version:") !== desired ||
				field(report, "Architecture:") !== expected
			)
				throw new Error("DEB product does not match its signed metadata.");
			await checked("/usr/bin/dpkg", [
				"--no-act",
				"--refuse-downgrade",
				"--install",
				file,
			]);
		}
	}
	async function installed(): Promise<Product | undefined> {
		if (platform === "darwin") {
			const result = await run("/usr/sbin/pkgutil", ["--pkg-info", id]);
			if (
				result.code === 1 &&
				[result.stdout, result.stderr].some(
					(text) => text.trim() === `No receipt for '${id}' found at '/'.`,
				)
			)
				return;
			if (result.code === 0 && field(result.stdout, "package-id:") === id)
				return { id, version: version.parse(field(result.stdout, "version:")) };
		} else if (platform === "win32") {
			const key = `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${id}`;
			const result = await run(`${system}\\reg.exe`, ["query", key, "/reg:64"]);
			if (
				result.code === 1 &&
				result.stderr.trim() ===
					"ERROR: The system was unable to find the specified registry key or value."
			)
				return;
			const lines = result.stdout.trim().split(/\r?\n/u);
			const values = lines.filter((line) =>
				/^\s*DisplayVersion\s+REG_SZ\s+\S+\s*$/u.test(line),
			);
			if (
				result.code === 0 &&
				lines[0]?.toLowerCase() ===
					key.replace("HKLM", "HKEY_LOCAL_MACHINE").toLowerCase() &&
				values.length === 1
			)
				return {
					id,
					version: version.parse(values[0]?.trim().split(/\s+/u).at(-1)),
				};
		} else {
			const result = await run("/usr/bin/dpkg-query", [
				"-W",
				"-f=${Package}\\t${Status}\\t${Version}",
				id,
			]);
			if (
				result.code === 1 &&
				result.stderr.trim() === `dpkg-query: no packages found matching ${id}`
			)
				return;
			const [name, status, found, ...extra] = result.stdout.trim().split("\t");
			if (
				result.code === 0 &&
				name === id &&
				status === "install ok installed" &&
				!extra.length
			)
				return { id, version: version.parse(found) };
		}
		throw new Error(
			"Unable to confirm installed product identity and version.",
		);
	}
	async function install(file: string) {
		const result =
			platform === "darwin"
				? await run("/usr/sbin/installer", ["-pkg", file, "-target", "/"])
				: platform === "win32"
					? await run(`${system}\\msiexec.exe`, [
							"/i",
							file,
							"/qn",
							"/norestart",
						])
					: await run("/usr/bin/dpkg", [
							"--refuse-downgrade",
							"--install",
							file,
						]);
		if (platform === "win32" && (result.code === 3010 || result.code === 1641))
			return "pending-reboot";
		if (result.code !== 0)
			throw new Error("Desktop installer outcome requires observation.");
		return "submitted";
	}
	return { verify, installed, install };
}
