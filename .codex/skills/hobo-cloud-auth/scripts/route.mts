import { once } from "node:events";
import { createServer } from "node:net";
import { z } from "zod";

const portNumber = z.number().int().min(1).max(65535);
const reserved = new Set([
	22, 8000, 8001, 8080, 8081, 8082, 8083, 8085, 9222, 31460, 50002,
]);
const eligible = (port: number) => port >= 1024 && !reserved.has(port);
const target = z.strictObject({
	flow: z.enum(["relay-mcp", "fleet", "device", "owner-store", "loopback"]),
	cloudWeb: z.boolean(),
	port: portNumber.optional(),
	environmentId: z.string().min(1).optional(),
	auth: z
		.enum([
			"verified",
			"callback-unreachable",
			"setup-only",
			"unavailable",
			"failed",
			"declined",
		])
		.optional(),
	status: z.unknown().optional(),
	refreshed: z.boolean().default(false),
	afterLogin: z.boolean().default(false),
	afterSetup: z.boolean().default(false),
});
const snapshot = z.object({
	environment_id: z.string().min(1),
	observations_current: z.literal(true),
	portals_error: z.null().optional(),
	portals: z.array(
		z.object({
			port: portNumber,
			protocol: z.enum(["http", "ssh", "tcp"]),
			url: z.string().nullish(),
		}),
	),
});

function previewOrigin(value: string | null | undefined, port: number) {
	if (!value || !URL.canParse(value)) return;
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		url.port ||
		(value !== url.origin && value !== url.origin + "/") ||
		!url.hostname.endsWith(`--${port}--preview.chatgpt.site`)
	)
		return;
	return url.origin;
}

function loginArgs(origin: string, port: number) {
	return [
		"mcp",
		"login",
		"hobo-relay",
		"--oauth-client-registration",
		"dcr",
		"-c",
		`mcp_oauth_callback_port=${port}`,
		"-c",
		`mcp_oauth_callback_url="${origin}/callback"`,
	];
}

async function free(port: number) {
	await using listener = createServer((socket) => socket.destroy());
	listener.listen({ port, host: "0.0.0.0", exclusive: true });
	try {
		await once(listener, "listening");
		return true;
	} catch {
		return false;
	}
}

export async function next(input: unknown, available = free) {
	const parsed = target.safeParse(input);
	if (!parsed.success) return { action: "invalid" };
	const step = parsed.data;
	if (!step.auth) return { action: "auth_check" };
	if (step.auth === "verified") return { action: "done" };
	if (
		!step.afterLogin &&
		step.flow === "relay-mcp" &&
		step.auth === "setup-only"
	)
		return { action: "relay_preflight" };
	if (step.afterLogin || step.auth !== "callback-unreachable" || !step.cloudWeb)
		return { action: "stop" };
	if (step.flow !== "relay-mcp")
		return { action: step.flow === "fleet" ? "device_login" : "native_auth" };
	if (step.port && !eligible(step.port)) return { action: "choose_port" };
	if (!Object.hasOwn(step, "status"))
		return { action: step.refreshed ? "status_unknown" : "environment_status" };
	const retry = {
		action: step.refreshed ? "status_unknown" : "environment_status",
	};
	const current = snapshot.safeParse(step.status);
	if (
		!current.success ||
		(step.environmentId && current.data.environment_id !== step.environmentId)
	)
		return retry;
	const candidates = current.data.portals.filter(
		(p) =>
			p.protocol === "http" &&
			eligible(p.port) &&
			(!step.port || p.port === step.port),
	);
	if (!candidates.length) {
		if (step.afterSetup) return retry;
		const port = step.port ?? 3000;
		if (
			current.data.portals.some((p) => p.port === port) ||
			!(await available(port))
		)
			return { action: "choose_port" };
		return { action: "show_setup", port };
	}
	let pending = false;
	for (const entry of candidates.sort(
		(a, b) => Number(b.port === 3000) - Number(a.port === 3000),
	)) {
		const origin = previewOrigin(entry.url, entry.port);
		if (
			!origin ||
			candidates.filter((p) => p.port === entry.port).length !== 1
		) {
			pending = true;
			continue;
		}
		if (await available(entry.port)) {
			return {
				action: "preview_login",
				port: entry.port,
				args: loginArgs(origin, entry.port),
			};
		}
	}
	return pending ? retry : { action: "choose_port" };
}

if (import.meta.main) {
	process.stdin.setEncoding("utf8");
	let raw = "";
	for await (const part of process.stdin) raw += part;
	try {
		const result = await next(JSON.parse(raw));
		console.log(JSON.stringify(result));
		if (result.action === "invalid") process.exitCode = 1;
	} catch {
		console.log(JSON.stringify({ action: "invalid" }));
		process.exitCode = 1;
	}
}
