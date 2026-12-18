import {
	type CommandModule,
	type CommandResult,
	UsageError,
} from "@hobo/commands";
import {
	type ControlApiServerOptions,
	createControlApiServer,
} from "@hobo/ui-control-api";
import { defaultHoboHome } from "./bare-metal-yard.js";
import { cdFlagsOf } from "./cd-render.js";
import { topologyFilesOf } from "./cd-topology.js";
import { isJsonNumber, isJsonString, type JsonObject } from "./json.js";

export type ControlMounts = Pick<
	ControlApiServerOptions,
	Extract<keyof ControlApiServerOptions, "operations" | "projects">
>;

export async function startControlServer(
	listener: Pick<ControlApiServerOptions, "hoboHome" | "host" | "port">,
	mounts: ControlMounts = {},
) {
	const selected = { ...mounts };
	if (Object.keys(selected).some((k) => k !== "operations" && k !== "projects"))
		throw new UsageError("Unknown control API mount", [
			"Only operations and project readers may be mounted.",
		]);
	return createControlApiServer({ ...selected, ...listener });
}

export interface ServeControlCommandDeps {
	readonly controlMounts?: ControlMounts;
	readonly env?: NodeJS.ProcessEnv;
	readonly hoboHome?: string;
	readonly port?: number;
	readonly host?: string;
	readonly once?: boolean;
	readonly log?: (line: string) => void;
	readonly serveCd?: (input: {
		readonly env: NodeJS.ProcessEnv;
		readonly hoboHome: string;
		readonly cwd: string;
		readonly simulate: boolean;
		readonly host: string;
		readonly port: number;
		readonly log: (line: string) => void;
		readonly topologyFiles?: readonly string[];
	}) => Promise<
		| {
				readonly ok: true;
				readonly url: string;
				readonly port: number;
				reload?(): Promise<void>;
				close(): Promise<void>;
		  }
		| {
				readonly ok: false;
				readonly code: string;
				readonly message: string;
				readonly remediation: readonly string[];
		  }
	>;
}

async function defaultServeCd(
	input: Parameters<NonNullable<ServeControlCommandDeps["serveCd"]>>[0],
): ReturnType<NonNullable<ServeControlCommandDeps["serveCd"]>> {
	if (input.env.HOBO_CD_RELEASE_HOST !== undefined) {
		if (!input.simulate && input.env.HOBO_CD_RELEASE_HOST === "enabled") {
			const { serveProductionCd } = await import("./cd-production-host.js");
			const server = await serveProductionCd(input).catch(() => undefined);
			if (server)
				return {
					ok: true,
					url: server.url,
					port: server.port,
					close: server.close,
					reload: server.reload,
				};
		}
		return {
			ok: false,
			code: "cd-operator-host-refused",
			message: "The authenticated release host could not start.",
			remediation: [
				"Use HOBO_CD_RELEASE_HOST=enabled without --simulate. Verify the owner's session, operator grants, HTTPS identity and release bindings.",
			],
		};
	}
	const { openCdRuntime } = await import("./cd-runtime.js");
	const { withOwnerJournalFleet } = await import("./cd-owner-journal.js");
	const journal = await withOwnerJournalFleet(input.env, input.cwd);
	const runtime = await openCdRuntime({
		env: journal.env,
		...(journal.readSecret !== undefined
			? { readSecret: journal.readSecret }
			: undefined),
		home: input.hoboHome,
		cwd: input.cwd,
		simulate: input.simulate,
		...(input.topologyFiles
			? { topologyFiles: input.topologyFiles }
			: undefined),
	});
	if (!runtime.ok) {
		const first = runtime.reasons[0];
		return {
			ok: false,
			code: first?.code ?? "cd-serve-refused",
			message: first?.message ?? "the CD runtime could not be composed",
			remediation: runtime.reasons.map((r) => r.remediation),
		};
	}
	const { startCdServer } = await import("./cd-serve.js");
	const server = await startCdServer({
		runtime: runtime.value,
		host: input.host,
		port: input.port,
		log: input.log,
	});
	return {
		ok: true,
		url: server.url,
		port: server.port,
		close: () => server.close(),
	};
}

export function createServeControlCommand(
	deps: ServeControlCommandDeps = {},
): CommandModule {
	return {
		implemented: true,
		async run({ args, flags }) {
			const f = cdFlagsOf(flags);
			const env = deps.env ?? process.env;
			const target = args[0] ?? "control";
			if (target === "cd") return serveCd(deps, f, env);
			if (target !== "control") {
				return {
					ok: false,
					code: "HOBO_SERVE_USAGE",
					message: `hobo serve: unknown target '${target}' (supported: control, cd)`,
					remediation: [
						"hobo serve control [--port 8790]",
						"hobo serve cd [--port 8791] [--host 127.0.0.1] [--simulate]",
					],
					data: {
						usage: "hobo serve control [--port 8790]",
					},
				};
			}
			const hoboHome =
				deps.hoboHome ??
				(isJsonString(f.home) && f.home.length > 0
					? f.home
					: defaultHoboHome(env));
			const port =
				deps.port ??
				(isJsonNumber(f.port)
					? f.port
					: isJsonString(f.port)
						? Number(f.port)
						: Number(env.HOBO_CONTROL_PORT ?? 8790));
			const host = deps.host ?? (isJsonString(f.host) ? f.host : "127.0.0.1");
			const log = deps.log ?? ((line: string) => console.error(line));
			const server = await startControlServer(
				{
					hoboHome,
					host,
					port: Number.isFinite(port) ? port : 8790,
				},
				deps.controlMounts,
			);
			log(
				`hobo serve control: ${server.url} (HOBO_HOME=${hoboHome}) yard=/v1/yard/snapshot stream=/v1/yard/stream`,
			);

			if (deps.once) {
				await server.close();
				return {
					ok: true,
					message: `hobo serve control: bound ${server.url}`,
					data: { url: server.url, port: server.port, hoboHome },
				};
			}

			await new Promise<void>((resolve, reject) => {
				const stop = () => {
					process.removeListener("SIGINT", stop);
					process.removeListener("SIGTERM", stop);
					void server.close().then(resolve, reject);
				};
				process.once("SIGINT", stop);
				process.once("SIGTERM", stop);
			});
			return {
				ok: true,
				message: `hobo serve control: stopped`,
				data: { url: server.url },
			};
		},
	};
}

async function serveCd(
	deps: ServeControlCommandDeps,
	f: JsonObject,
	env: NodeJS.ProcessEnv,
): Promise<CommandResult> {
	const hoboHome =
		deps.hoboHome ??
		(isJsonString(f.home) && f.home.length > 0 ? f.home : defaultHoboHome(env));
	const port =
		deps.port ??
		(isJsonNumber(f.port)
			? f.port
			: isJsonString(f.port)
				? Number(f.port)
				: Number(env.HOBO_CD_PORT ?? 8791));
	const host = deps.host ?? (isJsonString(f.host) ? f.host : "127.0.0.1");
	const log = deps.log ?? ((line: string) => console.error(line));
	const simulate = f.simulate === true || f.simulate === "true";
	const started = await (deps.serveCd ?? defaultServeCd)({
		env,
		hoboHome,
		cwd: isJsonString(f.cwd) ? f.cwd : process.cwd(),
		simulate,
		host,
		port: Number.isFinite(port) ? port : 8791,
		log,
		topologyFiles: topologyFilesOf(f, env),
	});
	if (!started.ok)
		return {
			ok: false,
			status: "refused",
			code: started.code,
			message: `hobo serve cd: ${started.message}`,
			remediation: [...started.remediation],
			data: { target: "cd", simulated: simulate },
		};
	if (deps.once) {
		await started.close();
		return {
			ok: true,
			code: "HOBO_SERVE_CD_BOUND",
			message: `hobo serve cd: bound ${started.url}`,
			data: {
				url: started.url,
				port: started.port,
				hoboHome,
				simulated: simulate,
			},
		};
	}
	await new Promise<void>((resolve, reject) => {
		const refresh = () => {
			void started.reload?.().then(
				() => log("hobo serve cd: reloaded owner enrollment"),
				() =>
					log(
						"hobo serve cd: reload refused. Check enrollment, listener health and journal access.",
					),
			);
		};
		if (started.reload) process.on("SIGHUP", refresh);
		const stop = () => {
			process.removeListener("SIGHUP", refresh);
			process.removeListener("SIGINT", stop);
			process.removeListener("SIGTERM", stop);
			void started.close().then(resolve, reject);
		};
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
	});
	return {
		ok: true,
		code: "HOBO_SERVE_CD_STOPPED",
		message: "hobo serve cd: drained and stopped",
		data: { url: started.url, simulated: simulate },
	};
}
