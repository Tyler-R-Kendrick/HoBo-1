import { spawnSync } from "node:child_process";
import {
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import {
	applyEgressToProcess,
	ceremonyProperties,
	check,
	eventsFromWire,
	REACHES_FRONTIER,
	secretStoreLocatorPath,
	type WireMessage,
} from "@hobo/ci";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { z } from "zod";

import type { JsonObject } from "../../../src/json.js";
import { composeHoboMcp } from "../../../src/mcp-serve.js";
import { localOperatorAuth, serveMcpStdio } from "../../../src/mcp-stdio.js";
import {
	type OwnerWriteGuardPlatform,
	ownerWriteGuard,
} from "../../../src/owner-write-guard.js";
import { copiedSession, startFakeInfisical } from "./fake-infisical-api.js";
import { fakeNeon, stagedCdFixture } from "./fake-providers.js";
import { startTlsWorld } from "./tls-world.js";

export type ExplorerEnvironment = Readonly<{
	enter(variables: Readonly<Record<string, string>>): void;
	leave(): void;
}>;

export function explorerEnvironment(host: {
	readonly stub: (name: string, value: string) => void;
	readonly unstub: () => void;
	readonly env: NodeJS.ProcessEnv;
}): ExplorerEnvironment {
	const dispatcher = getGlobalDispatcher();
	return {
		enter(variables) {
			for (const [name, value] of Object.entries(variables))
				host.stub(name, value);
			applyEgressToProcess(host.env);
		},
		leave() {
			host.unstub();
			setGlobalDispatcher(dispatcher);
		},
	};
}

const UNSYNCED_GUARD: OwnerWriteGuardPlatform = {
	noFollow: constants.O_NOFOLLOW,
	sync: () => undefined,
};
function ownerWriteGuardAcceptsChain(directory: string): boolean {
	const uid = process.getuid?.();
	let current = realpathSync(directory);
	const rootOwner = lstatSync(path.parse(current).root).uid;
	for (;;) {
		const info = lstatSync(current);
		if (
			!info.isDirectory() ||
			(uid !== undefined &&
				info.uid !== uid &&
				info.uid !== 0 &&
				info.uid !== rootOwner) ||
			((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)
		)
			return false;
		const parent = path.dirname(current);
		if (parent === current) return true;
		current = parent;
	}
}

function runsScriptsFrom(directory: string): boolean {
	const probe = mkdtempSync(path.join(directory, "hobo-explore-exec-"));
	try {
		const script = path.join(probe, "probe");
		writeFileSync(script, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		return spawnSync(script).status === 0;
	} finally {
		rmSync(probe, { recursive: true, force: true });
	}
}

function scratchRootForTheExplorer(): string {
	const candidates = ["/dev/shm", tmpdir(), homedir()].filter((candidate) =>
		existsSync(candidate),
	);
	const accepted = candidates.find(
		(candidate) =>
			ownerWriteGuardAcceptsChain(candidate) && runsScriptsFrom(candidate),
	);
	if (accepted === undefined)
		throw new Error(
			`ceremony explorer: no usable scratch root among ${candidates.join(", ")}; each needs every ancestor owned by this user or root and not group- or world-writable unless sticky, and must let the fake Vercel CLI run (not mounted noexec)`,
		);
	return accepted;
}

const SCRATCH = scratchRootForTheExplorer();
const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const LIVE_HOST = {
	roots: { listChanged: true },
	elicitation: { form: {}, url: {} },
};

export interface Schedule {
	readonly declineSignInLink: number;
	readonly declineForm: number;
	readonly wrongPaste: number;
	readonly infisicalFault: "none" | "503" | "expired";
	readonly declineVercelLink: number;
	readonly denyVercel: number;
	readonly restartAfterCapture: boolean;
}

const message = z.record(z.string(), z.json());
type Message = z.infer<typeof message>;

function virtualClock() {
	let at = 1_000_000;
	const timers: { due: number; fire: () => void }[] = [];
	return {
		now: () => at,
		sleep: (ms: number) =>
			new Promise<void>((resolve) => {
				timers.push({ due: at + ms, fire: resolve });
			}),
		advance() {
			const due = Math.min(...timers.map((timer) => timer.due));
			if (!Number.isFinite(due)) return false;
			at = Math.max(at, due);
			for (const timer of timers.splice(0).filter((t) => {
				if (t.due <= at) return true;
				timers.push(t);
				return false;
			}))
				timer.fire();
			return true;
		},
	};
}

export async function runSchedule(
	schedule: Schedule,
	environment: ExplorerEnvironment,
) {
	const api = await startFakeInfisical("org-1");
	api.seedJournalFleet();
	const config = mkdtempSync(path.join(SCRATCH, "hobo-explore-"));
	const { vercel, args, cli } = stagedCdFixture(config);
	const neon = fakeNeon();
	const world = await startTlsWorld({
		"app.infisical.com": api.handle,
		"api.vercel.com": vercel.handle,
		"neon.new": neon.handle,
	});

	for (const where of new Set([REPO, process.cwd()])) {
		const locator = secretStoreLocatorPath(where, { XDG_CONFIG_HOME: config });
		mkdirSync(path.dirname(locator), { recursive: true, mode: 0o700 });
		writeFileSync(
			locator,
			JSON.stringify({
				HOBO_SECRET_STORE: "infisical",
				INFISICAL_PROJECT_ID: "proj-1",
			}),
		);
	}
	environment.enter({
		XDG_CONFIG_HOME: config,
		XDG_STATE_HOME: config,
		CLAUDE_CODE_REMOTE: "true",
		HOBO_VERCEL_CLI: cli,
		GITHUB_HEAD_REF: process.env.GITHUB_HEAD_REF || "hobo-explore",
		HTTPS_PROXY: world.proxyUrl,
		HTTP_PROXY: world.proxyUrl,
		NO_PROXY: "",
		NODE_EXTRA_CA_CERTS: world.caBundle,
	});
	if (schedule.infisicalFault === "503") api.fail("create-identity", 503);

	const wire: WireMessage[] = [];
	const secrets: string[] = [];
	const story: string[] = [];
	const retryWaits: number[] = [];
	const clock = virtualClock();
	const owner = { ...schedule };
	let vercelActed = Promise.withResolvers<void>();
	let signedIn = false;

	function startServer() {
		const toServer = new PassThrough();
		const fromServer = new PassThrough();
		const composed = composeHoboMcp({
			output: fromServer,
			projectDir: config,
			remote: true,
			clock,
			retrySleep: async (ms) => {
				retryWaits.push(ms);
			},
			ownerWriteGuardFor: (scope, project) =>
				ownerWriteGuard(scope, project, UNSYNCED_GUARD),
		});
		const serving = serveMcpStdio({
			server: composed.server,
			auth: localOperatorAuth({}),
			input: toServer,
			output: fromServer,
			session: composed.session,
		}).finally(() => composed.close());
		return { toServer, fromServer, serving };
	}

	let server = startServer();
	const inbox: Message[] = [];
	const waiters: (() => void)[] = [];
	const listen = (stream: PassThrough) => {
		let buffer = "";
		stream.on("data", (chunk: Buffer) => {
			buffer += chunk.toString();
			let nl = buffer.indexOf("\n");
			while (nl !== -1) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				nl = buffer.indexOf("\n");
				if (line.trim() === "") continue;
				wire.push({ to: "host", message: line });
				const parsed = message.parse(JSON.parse(line));
				if (parsed.method === "elicitation/create") void answerPrompt(parsed);
				else inbox.push(parsed);
			}
			for (const wake of waiters.splice(0)) wake();
		});
	};
	const send = (m: Message) => {
		const line = JSON.stringify(m);
		wire.push({ to: "server", message: line });
		server.toServer.write(`${line}\n`);
	};
	const next = async (match: (m: Message) => boolean): Promise<Message> => {
		for (;;) {
			const at = inbox.findIndex(match);
			const [found] = at === -1 ? [] : inbox.splice(at, 1);
			if (found !== undefined) return found;
			await new Promise<void>((resolve) => waiters.push(resolve));
		}
	};
	listen(server.fromServer);

	async function answerPrompt(prompt: Message) {
		const id = prompt.id ?? null;
		const { requestedSchema } = z
			.object({
				requestedSchema: z.object({
					properties: z.record(z.string(), z.record(z.string(), z.json())),
				}),
			})
			.parse(prompt.params);
		const link = z
			.object({ default: z.string() })
			.safeParse(requestedSchema.properties.link);
		const vercelLink =
			link.success && new URL(link.data.default).hostname === "vercel.com"
				? link.data.default
				: undefined;
		if (vercelLink !== undefined) {
			story.push("form: vercel");
			const acted = vercelActed;
			if (owner.declineVercelLink > 0) {
				owner.declineVercelLink -= 1;
				send({ jsonrpc: "2.0", id, result: { action: "decline" } });
				return acted.resolve();
			}
			if (owner.denyVercel > 0) {
				owner.denyVercel -= 1;
				vercel.deny(vercelLink);
			} else vercel.approve(vercelLink);
			send({
				jsonrpc: "2.0",
				id,
				result: { action: "accept", content: { done: true } },
			});
			return acted.resolve();
		}
		story.push("form: sign-in");
		if (owner.declineSignInLink > 0 || owner.declineForm > 0) {
			if (owner.declineSignInLink > 0) owner.declineSignInLink -= 1;
			else owner.declineForm -= 1;
			return send({ jsonrpc: "2.0", id, result: { action: "decline" } });
		}
		if (owner.wrongPaste > 0) {
			owner.wrongPaste -= 1;
			return send({
				jsonrpc: "2.0",
				id,
				result: { action: "accept", content: { value: "not-a-session!" } },
			});
		}
		const jwt = api.signIn();
		const copied = copiedSession(jwt);
		secrets.push(jwt, copied);
		signedIn = true;
		if (owner.infisicalFault === "expired") {
			owner.infisicalFault = "none";
			api.expireAll();
		}
		return send({
			jsonrpc: "2.0",
			id,
			result: { action: "accept", content: { value: copied } },
		});
	}

	let ids = 0;
	const call = async (tool: string, args: JsonObject) => {
		ids += 1;
		const id = ids;
		send({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name: tool, arguments: args },
		});
		return JSON.stringify(
			await next((m) => m.id === id && m.method === undefined),
		);
	};

	ids += 1;
	send({
		jsonrpc: "2.0",
		id: ids,
		method: "initialize",
		params: { protocolVersion: "2025-11-25", capabilities: LIVE_HOST },
	});
	await next((m) => m.id === ids);

	try {
		for (let step = 0; step < 16; step += 1) {
			let settled = false;
			const pending = call("cd", {
				args,
				cwd: REPO,
			}).then((ran) => {
				settled = true;
				return ran;
			});
			while (!settled) {
				await Promise.race([pending, vercelActed.promise]);
				if (settled) break;
				vercelActed = Promise.withResolvers<void>();
				while (!settled) {
					clock.advance();
					await new Promise<void>((resolve) => setImmediate(resolve));
				}
			}
			const ran = await pending;
			const code = /\\"code\\":\\"(\w+)\\"/u.exec(ran)?.[1];
			story.push(`cd: ${code ?? ran.slice(0, 300)}`);
			if (code === "HOBO_CD_VERCEL_DEVICE_DENIED") break;
			if (owner.restartAfterCapture && signedIn) {
				owner.restartAfterCapture = false;
				server.toServer.end();
				await server.serving;
				server = startServer();
				listen(server.fromServer);
				ids += 1;
				send({
					jsonrpc: "2.0",
					id: ids,
					method: "initialize",
					params: { protocolVersion: "2025-11-25", capabilities: LIVE_HOST },
				});
				await next((m) => m.id === ids);
				continue;
			}
			if (code?.startsWith("HOBO_CD_") && !/PLAN_REJECTED/u.test(code))
				continue;
			break;
		}
	} finally {
		server.toServer.end();
		await server.serving;
		await world.close();
		await api.close();
		environment.leave();
		rmSync(config, { recursive: true, force: true });
	}
	return {
		events: eventsFromWire(wire),
		secrets,
		blocked: world.blocked,
		story,
		retryWaits,
	};
}

export function verdictsOf(run: Awaited<ReturnType<typeof runSchedule>>) {
	return ceremonyProperties({ secrets: run.secrets })
		.map((property) => check(property, run.events))
		.filter((verdict) => !verdict.holds);
}

export function expectedOutcome(
	schedule: Schedule,
	run: Awaited<ReturnType<typeof runSchedule>>,
): boolean {
	if (schedule.infisicalFault === "503" && !run.retryWaits.includes(500))
		return false;
	const reached = check(REACHES_FRONTIER, run.events).holds;
	if (schedule.denyVercel === 0) return reached;
	const result = run.events.filter((event) => event.kind === "result").at(-1);
	return (
		result?.kind === "result" &&
		result.code === "HOBO_CD_VERCEL_DEVICE_DENIED" &&
		!reached
	);
}

export const BASE: Schedule = {
	declineSignInLink: 0,
	declineForm: 0,
	wrongPaste: 0,
	infisicalFault: "none",
	declineVercelLink: 0,
	denyVercel: 0,
	restartAfterCapture: false,
};

export function exhaustive(
	infisicalFault: Schedule["infisicalFault"],
): Schedule[] {
	const schedules: Schedule[] = [];
	for (const declineSignInLink of [0, 1])
		for (const form of ["valid", "wrong", "decline"] as const)
			for (const declineVercelLink of [0, 1])
				for (const denyVercel of [0, 1])
					schedules.push({
						...BASE,
						declineSignInLink,
						declineForm: form === "decline" ? 1 : 0,
						wrongPaste: form === "wrong" ? 1 : 0,
						infisicalFault,
						declineVercelLink,
						denyVercel,
					});
	return schedules;
}

export async function explore(
	schedules: readonly Schedule[],
	environment: ExplorerEnvironment,
): Promise<string[]> {
	const groups = new Map<string, { count: number; example: string }>();
	for (const schedule of schedules) {
		const run = await runSchedule(schedule, environment);
		const failed = verdictsOf(run).map(
			(verdict) =>
				`${verdict.property}${verdict.at === undefined ? "" : ` @${verdict.at}`}`,
		);
		if (run.blocked.length > 0)
			failed.push(`egress outside the proxy: ${run.blocked.join(", ")}`);
		if (!expectedOutcome(schedule, run))
			failed.push("unexpected terminal outcome");
		if (failed.length === 0) continue;
		const key = failed.join(" & ");
		const group = groups.get(key) ?? {
			count: 0,
			example: `${JSON.stringify(schedule)} → ${run.story.join(" | ")}`,
		};
		group.count += 1;
		groups.set(key, group);
	}
	return [...groups].map(
		([key, group]) => `${group.count}× ${key}\n  e.g. ${group.example}`,
	);
}
