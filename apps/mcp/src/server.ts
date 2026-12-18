import {
	type CommandModule,
	createHoboCli,
	type HoboCli,
} from "@hobo/commands";
import { CREDENTIAL_AUDIT_RETENTION } from "@hobo/identity-core";
import type { JsonValue } from "@hobo-labs/core/json";
import { isJsonObject, isJsonString } from "@hobo-labs/core/json-value";
import type { ParsedMcpToolDeclaration } from "./_generated/cue/hobo/parse.js";
import { checkObservationSource } from "./_generated/cue/mcp_observations/parse.js";
import { type AgentControlHost, agentControls } from "./agent-control.js";
import {
	type AuthContext,
	type AuthDecisionEvent,
	authorizeBinding,
	authorizedToolNames,
	denyToolDecision,
	type InertOutputObservation,
	MCP_EVENTS_SCHEMA_VERSION,
	MCP_TOOL_CALL_DECIDED,
	observeToolOutput,
	type ToolCallInput,
	type ToolDecision,
} from "./auth.js";
import { type CdAgentHost, callCdTool } from "./cd-capabilities.js";
import {
	createObservationReader,
	type ObservationApproval,
	type ObservationBudget,
	type ObservationProjections,
} from "./observations.js";
import {
	createRateLimiter,
	createThrottleEvent,
	MCP_RATE_LIMITED_CODE,
	type RateLimitEvent,
	type RateLimiter,
	type RateLimitPolicy,
} from "./rate-limit.js";
import {
	assertToolSurfaceParity,
	findTool,
	listedTools,
	MCP_TOOL_SURFACE,
	type ParityReport,
	type ToolDescriptor,
} from "./tool-surface.js";

export type { ToolCallInput } from "./auth.js";

// domain-view: the inert tool-call result; its wire form is McpToolCallResult
export interface ToolCallResult {
	readonly ok: boolean;
	readonly tool: string;
	readonly status: string;
	readonly code: string;
	readonly output: unknown;
	readonly decision?: ToolDecision;
	readonly error?: { readonly code: string; readonly message: string };
}

export interface HoboMcpServer {
	readonly listTools: (auth?: AuthContext) => readonly ToolDescriptor[];
	readonly parity: () => ParityReport;
	readonly authorizedTools: (auth: AuthContext) => readonly string[];
	readonly authorizeTool: (
		name: string,
		auth: AuthContext,
	) => ToolCallResult | undefined;
	readonly callTool: (
		name: string,
		input: ToolCallInput,
		auth: AuthContext,
		options?: { correlationId?: string; signal?: AbortSignal },
	) => Promise<ToolCallResult>;
	readonly observeToolOutput: (input: {
		auth: AuthContext;
		tool: string;
		output: JsonValue;
	}) => InertOutputObservation;
	readonly getAuditEvents: () => readonly AuthDecisionEvent[];
	readonly getRateLimitEvents: () => readonly RateLimitEvent[];
}

export interface CreateHoboMcpServerOptions {
	readonly cli: HoboCli;
	readonly cd?: CdAgentHost;
	readonly isStagedCdSelection?: (args: readonly string[]) => boolean;
	readonly projections?: ObservationProjections;
	readonly controls?: AgentControlHost;
	readonly observationApproval?: ObservationApproval;
	readonly observationBudget?: ObservationBudget;
	readonly resolveOperations?: (
		auth: AuthContext,
	) => Promise<CommandModule | undefined>;
	readonly surface?: readonly ToolDescriptor[];
	readonly auditSink?: (event: AuthDecisionEvent) => void;
	readonly now?: () => string;
	readonly rateLimit?: RateLimitPolicy;
	readonly clock?: () => number;
	readonly rateLimitAuditSink?: (event: RateLimitEvent) => void;
}

export function createHoboMcpServer(
	options: CreateHoboMcpServerOptions,
): HoboMcpServer {
	const surface = (options.surface ?? MCP_TOOL_SURFACE).map((tool) =>
		Object.freeze({
			...tool,
			capability: Object.freeze({ ...tool.capability }),
		}),
	);
	const now = options.now ?? (() => new Date().toISOString());
	const clock = options.clock ?? (() => Date.now());
	const limiter: RateLimiter | undefined = options.rateLimit
		? createRateLimiter(options.rateLimit)
		: undefined;
	const auditEvents: AuthDecisionEvent[] = [];
	const rateLimitEvents: RateLimitEvent[] = [];
	let seq = 0;
	const nextSeq = (): number => (seq += 1);

	function record(event: AuthDecisionEvent): void {
		auditEvents.push(structuredClone(event));
		options.auditSink?.(structuredClone(event));
	}

	const controls = agentControls({
		host: options.controls,
		clock,
		now,
		nextSeq,
		record,
	});
	const observations = createObservationReader({
		projections: options.projections,
		approval: options.observationApproval,
		budget: options.observationBudget,
		clock,
		now,
		nextSeq,
		record,
	});
	function recordThrottle(event: RateLimitEvent): void {
		rateLimitEvents.push(structuredClone(event));
		options.rateLimitAuditSink?.(structuredClone(event));
	}

	function authorize(
		name: string,
		auth: AuthContext,
		correlationId: string,
		request?: ToolCallInput,
	) {
		const tool = findTool(name, surface);
		const seq = nextSeq();
		const time = now();
		let outcome = tool
			? authorizeBinding({ auth, tool, request, correlationId, seq, now: time })
			: {
					decision: deniedUnknown(name, auth, correlationId, seq, time),
					binding: undefined,
					request: undefined,
				};
		if (auth.monitoring || outcome.decision.effect === "deny") {
			observations.remember(auth, outcome.decision.event);
			record(outcome.decision.event);
		}
		if (
			tool &&
			auth.monitoring &&
			outcome.decision.effect === "allow" &&
			!auth.monitoring.permits(auth, name)
		) {
			outcome = authorizeBinding({
				auth,
				tool,
				correlationId,
				seq: nextSeq(),
				now: now(),
			});
			observations.remember(auth, outcome.decision.event);
			record(outcome.decision.event);
		}
		return { ...outcome, known: tool !== undefined };
	}
	function throttle(
		name: string,
		auth: AuthContext,
		correlationId: string,
	): ToolCallResult | undefined {
		if (limiter) {
			const rl = limiter.check({
				tenant: auth.tenant,
				principal: auth.principal,
				now: clock(),
			});
			if (!rl.allowed) {
				const event = createThrottleEvent({
					tool: name,
					auth,
					decision: rl,
					correlationId,
					seq: nextSeq(),
					now: now(),
				});
				recordThrottle(event);
				return {
					ok: false,
					tool: name,
					status: "throttled",
					code: MCP_RATE_LIMITED_CODE,
					output: null,
					error: {
						code: MCP_RATE_LIMITED_CODE,
						message: `rate limit exceeded (${rl.reason}); retry after ${rl.retryAfterMs}ms`,
					},
				};
			}
		}
	}
	function checkAccess(
		name: string,
		auth: AuthContext,
		correlationId = `mcp:${name}:${auth.subject}`,
		request?: ToolCallInput,
	):
		| ToolCallResult
		| {
				tool: ParsedMcpToolDeclaration;
				decision: ToolDecision;
				request?: ToolCallInput;
		  } {
		const limited = throttle(name, auth, correlationId);
		if (limited) return limited;

		const {
			binding: tool,
			request: resolved,
			known,
			decision,
		} = authorize(name, auth, correlationId, request);
		if (!known) {
			return {
				ok: false,
				tool: name,
				status: "denied",
				code: "MCP_UNKNOWN_TOOL",
				output: null,
				decision,
				error: {
					code: "MCP_UNKNOWN_TOOL",
					message: `unknown tool "${name}"`,
				},
			};
		}

		if (!tool || decision.effect === "deny") {
			return {
				ok: false,
				tool: name,
				status: "denied",
				code: "MCP_SCOPE_DENIED",
				output: null,
				decision,
				error: { code: "MCP_SCOPE_DENIED", message: decision.reason },
			};
		}

		return { tool, decision, request: resolved };
	}
	return {
		authorizeTool(name, auth) {
			const outcome = checkAccess(name, auth);
			if ("ok" in outcome) return outcome;
			record(outcome.decision.event);
			return undefined;
		},
		listTools(auth) {
			if (auth) {
				const names = new Set(authorizedToolNames(auth, surface));
				const tools = listedTools(surface).filter((tool) =>
					names.has(tool.name),
				);
				const actions = auth.monitoring?.actions;
				const commands = actions
					? tools.map((tool) => ({
							...tool,
							summary:
								"Read-only monitoring. Supply one argument in args (" +
								actions.join(" or ") +
								"). Workspace and target are fixed.",
						}))
					: tools;
				return [
					...commands,
					...observations.list(auth),
					...controls.list(auth),
				];
			}
			return listedTools(surface);
		},
		parity() {
			return assertToolSurfaceParity(surface);
		},
		authorizedTools(auth) {
			return [
				...authorizedToolNames(auth, surface),
				...observations.list(auth).map((tool) => tool.name),
				...controls.list(auth).map((tool) => tool.name),
			];
		},
		async callTool(name, input, auth, callOptions) {
			const correlationId =
				callOptions?.correlationId ?? `mcp:${name}:${auth.subject}`;

			const control = controls.resolve(name);
			const source = checkObservationSource(name);
			if (control || source.ok) {
				const limited = throttle(name, auth, correlationId);
				if (limited) return limited;
			}
			if (control)
				return controls.call(
					control,
					input,
					auth,
					correlationId,
					callOptions?.signal,
				);
			if (source.ok)
				return observations.read(
					source.value,
					input,
					auth,
					correlationId,
					callOptions?.signal,
				);
			const outcome = checkAccess(name, auth, correlationId, input);
			if ("ok" in outcome) return outcome;
			const { tool, decision } = outcome;
			input = outcome.request ?? input;
			const ownerSetup =
				tool.verb === "cd" &&
				!auth.monitoring &&
				!options.cd &&
				auth.principal.kind === "user" &&
				!auth.principal.delegatedBy &&
				input?.camp === undefined &&
				Array.isArray(input?.args) &&
				input.args[0] === "up" &&
				input.args[1] === "--hand-off" &&
				(input.args.length === 2 ||
					(input.args.length === 12 &&
						input.args.every(isJsonString) &&
						options.isStagedCdSelection?.(input.args.slice(2)) === true));
			if (
				!auth.monitoring &&
				!ownerSetup &&
				(tool.verb === "cd" || tool.verb === "deploy")
			) {
				const result = await callCdTool(
					tool.verb === "cd" ? options.cd : undefined,
					input,
					auth,
					clock,
					callOptions?.signal ?? new AbortController().signal,
				);
				const scoped = result.ok
					? decision
					: denyToolDecision(decision, result.code);
				record(scoped.event);
				return { ...result, tool: tool.name, decision: scoped };
			}
			if (runsUntilStopped(tool.verb, input)) {
				const refused = denyToolDecision(decision, "long_running");
				record(refused.event);
				const command = ["hobo", tool.verb, ...(input.args ?? [])].join(" ");
				const output = {
					ok: false,
					status: "refused",
					code: "HOBO_MCP_LONG_RUNNING",
					message: `${command} runs until it is stopped, so a tool call cannot wait for it.`,
					remediation: [
						`Run \`${command}\` in a terminal and stop it with Ctrl+C.`,
					],
				};
				return {
					ok: false,
					tool: tool.name,
					status: output.status,
					code: output.code,
					output,
					decision: refused,
				};
			}
			if (!auth.monitoring) record(decision.event);
			const argv = buildArgv(tool.verb, input);
			const runOptions = input.cwd !== undefined ? { cwd: input.cwd } : {};
			let cli = options.cli;
			if (
				tool.verb === "access" &&
				(options.resolveOperations || input.args?.includes("operate"))
			) {
				const reject = (status: string, reason: string) => {
					const code = `HOBO_OPERATION_${status.toUpperCase()}`;
					return {
						ok: false,
						tool: tool.name,
						status,
						code,
						output: { ok: false, status, code, data: { status, reason } },
						decision,
					};
				};
				if (
					input.camp !== undefined ||
					input.cwd !== undefined ||
					input.args?.[0] !== "operate" ||
					input.args.length !== 2 ||
					!operationEnvelope(input.args[1])
				)
					return reject("refused", "invalid");
				if (!options.resolveOperations) return reject("refused", "unsupported");
				try {
					const access = await options.resolveOperations(auth);
					if (!access) return reject("denied", "resource_access");
					cli = createHoboCli({ commands: { access } });
				} catch {
					return reject("unavailable", "refresh_before_retry");
				}
			}
			if (auth.monitoring) {
				const unavailable: ToolCallResult = {
					tool: name,
					decision,
					status: "unavailable",
					code: "MCP_OBSERVATION_UNAVAILABLE",
					ok: false,
					output: null,
				};
				let summary: JsonValue | undefined;
				try {
					const run = await cli.run(argv, runOptions);
					if (run.exitCode === 0 && Buffer.byteLength(run.stdout) <= 1048576) {
						const envelope = parseEnvelope(run.stdout);
						if (envelope.ok === true)
							summary = monitoringSummary(name, input, envelope.data);
					}
				} catch {
					summary = undefined;
				}
				if (!auth.monitoring.permits(auth, name)) {
					const denied = authorize(name, auth, correlationId);
					return {
						...unavailable,
						status: "denied",
						code: "MCP_SCOPE_DENIED",
						decision: denied.decision,
					};
				}
				if (!summary) return unavailable;
				return {
					tool: name,
					decision,
					status: "ok",
					code: "HOBO_OK",
					ok: true,
					output: { ok: true, status: "ok", code: "HOBO_OK", data: summary },
				};
			}
			const run = await cli.run(argv, runOptions);
			const envelope = parseEnvelope(run.stdout);

			return {
				ok: run.exitCode === 0 && envelope.ok !== false,
				tool: tool.name,
				status: isJsonString(envelope.status) ? envelope.status : "unknown",
				code: isJsonString(envelope.code) ? envelope.code : "HOBO_OK",
				output: envelope,
				decision,
			};
		},
		observeToolOutput(input) {
			return observeToolOutput({ ...input, surface });
		},
		getAuditEvents() {
			return structuredClone(auditEvents);
		},
		getRateLimitEvents() {
			return structuredClone(rateLimitEvents);
		},
	};
}

function operationEnvelope(value: string | undefined) {
	if (!value || Buffer.byteLength(value) > 32768) return false;
	try {
		return isJsonObject(JSON.parse(value));
	} catch {
		return false;
	}
}

function runsUntilStopped(verb: string, input: ToolCallInput): boolean {
	const args = input.args ?? [];
	if (args.includes("--help") || args.includes("-h")) return false;
	if (verb === "serve") return true;
	return verb === "dev" && args.includes("--serve");
}

function buildArgv(verb: string, input: ToolCallInput): string[] {
	const argv = [verb, "--json"];
	if (input.camp !== undefined) {
		argv.push("--camp", input.camp);
	}
	if (input.args) {
		argv.push(...input.args);
	}
	return argv;
}

export interface CliEnvelope {
	ok?: boolean;
	status?: string;
	code?: string;
	message?: string;
	remediation?: string[];
	raw?: string;
	data?: JsonValue;
}

function monitoringSummary(
	name: string,
	input: ToolCallInput,
	data: JsonValue | undefined,
): JsonValue | undefined {
	if (!isJsonObject(data)) return;
	if (name === "ci") {
		if (data.connected !== true && data.connected !== false) return;
		return { connected: data.connected, isolated: data.isolated === true };
	}
	const logs = input.args?.[0] === "logs";
	const target = logs
		? data
		: Array.isArray(data.camps) && data.camps.length === 1
			? data.camps[0]
			: undefined;
	if (
		!isJsonObject(target) ||
		target.campId !== input.camp ||
		!Array.isArray(target.promotions)
	)
		return;
	const summary = {
		simulated: data.simulated === true,
		observed: target.observed != null,
		promotions: target.promotions.length,
	};
	if (!logs) return { ...summary, desired: target.desired != null };
	if (!Array.isArray(target.sets) || !Array.isArray(target.trails)) return;
	return { ...summary, sets: target.sets.length, trails: target.trails.length };
}
function parseEnvelope(stdout: string): CliEnvelope {
	try {
		const parsed = JSON.parse(stdout);
		if (isJsonObject(parsed)) {
			const envelope: CliEnvelope = {};
			if (parsed.ok === true || parsed.ok === false) envelope.ok = parsed.ok;
			if (isJsonString(parsed.status)) envelope.status = parsed.status;
			if (isJsonString(parsed.code)) envelope.code = parsed.code;
			if (isJsonString(parsed.message)) envelope.message = parsed.message;
			if (Array.isArray(parsed.remediation))
				envelope.remediation = parsed.remediation.filter((line) =>
					isJsonString(line),
				);
			if (parsed.data !== undefined) envelope.data = parsed.data;
			return envelope;
		}
		return { raw: stdout };
	} catch {
		return { raw: stdout };
	}
}

function deniedUnknown(
	name: string,
	auth: AuthContext,
	correlationId: string,
	seq: number,
	time: string,
): ToolDecision {
	const reason = `unknown tool "${name}"`;
	return {
		effect: "deny",
		tool: name,
		subject: auth.subject,
		tenant: auth.tenant,
		reason,
		event: {
			id: `evt-mcp-decided-${name}-${seq}`,
			type: MCP_TOOL_CALL_DECIDED,
			schemaVersion: MCP_EVENTS_SCHEMA_VERSION,
			tenant: auth.tenant,
			seq,
			time,
			actor: auth.principal,
			correlationId,
			retention: CREDENTIAL_AUDIT_RETENTION,
			data: { tool: name, subject: auth.subject, effect: "deny", reason },
		},
	};
}
