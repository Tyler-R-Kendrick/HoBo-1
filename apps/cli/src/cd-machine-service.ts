import { execFile } from "node:child_process";
import { get } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

export type MachineServices = Readonly<{
	change(name: string, action: "stop" | "restart"): Promise<void>;
	healthy(port: number, freight: string, signal: AbortSignal): Promise<boolean>;
	available?(name: string): Promise<boolean>;
}>;

const run = promisify(execFile);
export const systemServices = {
	async available(name: string) {
		const options = { timeout: 10000, windowsHide: true, maxBuffer: 65536 };
		if (process.platform === "linux") {
			const result = await run(
				"/usr/bin/systemctl",
				["--user", "show", "--property=LoadState,CanStart,CanStop", "--", name],
				options,
			);
			const flags = result.stdout.split("\n");
			return (
				flags.includes("LoadState=loaded") &&
				flags.includes("CanStart=yes") &&
				flags.includes("CanStop=yes")
			);
		}
		if (process.platform === "darwin") {
			await run(
				"/bin/launchctl",
				["print", `gui/${process.getuid?.()}/${name}`],
				options,
			);
			return true;
		}
		if (process.platform === "win32") {
			await run(
				"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
				[
					"-NoLogo",
					"-NonInteractive",
					"-NoProfile",
					"-Command",
					"Get-Service",
					"-Name",
					name,
					"-ErrorAction",
					"Stop",
				],
				options,
			);
			return true;
		}
		return false;
	},
	async change(name: string, action: "stop" | "restart") {
		const options = { timeout: 30000, windowsHide: true, maxBuffer: 65536 };
		if (process.platform === "linux") {
			await run("/usr/bin/systemctl", ["--user", action, "--", name], options);
		} else if (process.platform === "darwin") {
			const target = `gui/${process.getuid?.()}/${name}`;
			await run(
				"/bin/launchctl",
				action === "restart"
					? ["kickstart", "-k", target]
					: ["kill", "SIGTERM", target],
				options,
			);
		} else if (process.platform === "win32") {
			const script = action === "restart" ? "Restart-Service" : "Stop-Service";
			await run(
				"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
				[
					"-NoLogo",
					"-NonInteractive",
					"-NoProfile",
					"-Command",
					script,
					"-Name",
					name,
					"-ErrorAction",
					"Stop",
				],
				options,
			);
		} else throw new Error("Unsupported service platform.");
	},
	async healthy(port: number, freight: string, signal: AbortSignal) {
		return new Promise<boolean>((resolve) => {
			const request = get(
				{
					hostname: "127.0.0.1",
					port,
					path: "/healthz",
					agent: false,
					signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
				},
				(response) => {
					resolve(
						response.statusCode === 200 &&
							response.headers["x-hobo-freight"] === freight,
					);
					response.destroy();
				},
			);
			request.on("error", () => resolve(false));
		});
	},
};

export async function startService(
	service: Readonly<{ name: string; port: number }>,
	freight: string,
	signal: AbortSignal,
	services: MachineServices,
	beforeProbe?: () => Promise<void>,
) {
	await services.change(service.name, "restart");
	await beforeProbe?.();
	for (let attempt = 0; attempt < 12; attempt++) {
		signal.throwIfAborted();
		if (await services.healthy(service.port, freight, signal)) return;
		await wait(500, undefined, { signal });
	}
	throw new Error("Service did not report the new release.");
}
