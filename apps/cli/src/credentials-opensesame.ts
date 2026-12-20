import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CANONICAL_VERBS, parseArgv } from "@hobo/commands/argv";
import { isAmbientCredentialKey } from "@hobo/control-plane/ambient-credential";
import { OPENSESAME_CREDENTIALS } from "@hobo/mcp/handshake";
import {
	CHILD_MARKER,
	exitCodeOf,
	OpenSesameAdapterError,
	outcomeError,
	parseCredentialBindings,
	type RunInput,
	runProxied,
	SURROGATE_PATTERN,
} from "@hobo/secrets-opensesame";
import type { DefaultYardRuntimeOptions } from "./compose.js";
import { parseJsonValue } from "./json.js";
import type { PulumiAutomationAdapter } from "./pulumi-iac-provider.js";
import { nodeOptionsForRun } from "./relaunch-node-options.js";

export { OPENSESAME_CREDENTIALS };

export const CREDENTIAL_BINDINGS_FILE = "hobo.credentials.json";

export const OPENSESAME_PASS_ENV = [
	"HOBO_CREDENTIALS",
	"OPENSESAME_STORE_PASSWORD",
	"OPENSESAME_STORE_DIR",
] as const;

const surrogateRe = new RegExp(SURROGATE_PATTERN, "u");

type Stderr = NonNullable<RunInput["stderr"]>;

export type OpenSesameCredentialsErrorCode =
	| "OPENSESAME_PLACEHOLDERS_ONLY"
	| "OPENSESAME_CREDENTIALS_BESIDE_SURROGATE"
	| "OPENSESAME_BINDINGS_UNREADABLE"
	| "OPENSESAME_NOT_RELAUNCHED"
	| "OPENSESAME_LANE_NOT_BROKERED";

export class OpenSesameCredentialsError extends Error {
	readonly code: OpenSesameCredentialsErrorCode;

	constructor(code: OpenSesameCredentialsErrorCode, message: string) {
		super(message);
		this.name = "OpenSesameCredentialsError";
		this.code = code;
	}
}

export function wantsOpenSesameRelaunch(env: NodeJS.ProcessEnv): boolean {
	return (
		env.HOBO_CREDENTIALS === OPENSESAME_CREDENTIALS && env[CHILD_MARKER] !== "1"
	);
}

const VERBS: ReadonlySet<string> = new Set(
	CANONICAL_VERBS.map((verb) => verb.name),
);

export function runsAVerb(args: readonly string[]): boolean {
	let request: ReturnType<typeof parseArgv>;
	try {
		request = parseArgv(args);
	} catch {
		return false;
	}
	return request.verb !== null && !request.help && VERBS.has(request.verb);
}

const refusingAdapter: PulumiAutomationAdapter = Object.freeze({
	id: "opensesame-not-relaunched",
	preview: refuseUnrelaunched,
	apply: refuseUnrelaunched,
	destroy: refuseUnrelaunched,
	refresh: refuseUnrelaunched,
});

function refuseUnrelaunched(): never {
	throw new OpenSesameCredentialsError(
		"OPENSESAME_NOT_RELAUNCHED",
		`HOBO_CREDENTIALS=${OPENSESAME_CREDENTIALS}, but this invocation runs no verb, so it was not run under OpenSesame and holds no credential: nothing was deployed`,
	);
}

export function withoutCredentials(): DefaultYardRuntimeOptions {
	return { env: {}, iacAdapter: refusingAdapter };
}

export function usesOpenSesameCredentials(env: NodeJS.ProcessEnv): boolean {
	return (
		env.HOBO_CREDENTIALS === OPENSESAME_CREDENTIALS || env[CHILD_MARKER] === "1"
	);
}

export function requireOpenSesameSurrogate(env: NodeJS.ProcessEnv): void {
	const token = env.VERCEL_TOKEN;
	if (token === undefined || !surrogateRe.test(token)) {
		throw new OpenSesameCredentialsError(
			"OPENSESAME_PLACEHOLDERS_ONLY",
			`credentials come from OpenSesame (HOBO_CREDENTIALS=${OPENSESAME_CREDENTIALS}, or a proxied run's command), but VERCEL_TOKEN holds ${token === undefined || token === "" ? "nothing" : "a placeholder or a plain token"}, not an OpenSesame surrogate: nothing was deployed. Run hobo under OpenSesame (it relaunches itself when HOBO_CREDENTIALS=${OPENSESAME_CREDENTIALS}) with the surrogate-proxy plugin installed and on, and the token sealed with \`opensesame pass insert\``,
		);
	}
	const beside = Object.keys(env).filter((name) => {
		if (
			name === "VERCEL_TOKEN" ||
			name === "HOBO_CREDENTIALS" ||
			!isAmbientCredentialKey(name)
		)
			return false;
		const value = env[name];
		return value !== undefined && value !== "" && !surrogateRe.test(value);
	});
	if (beside.length > 0) {
		throw new OpenSesameCredentialsError(
			"OPENSESAME_CREDENTIALS_BESIDE_SURROGATE",
			`credentials come from OpenSesame (HOBO_CREDENTIALS=${OPENSESAME_CREDENTIALS}, or a proxied run's command), but this process also holds ${beside.join(", ")}: a credential beside the surrogate would be used outside OpenSesame, so nothing was deployed. Unset ${beside.length === 1 ? "it" : "them"} where hobo is started, or leave HOBO_CREDENTIALS unset to deploy with ${beside.length === 1 ? "it" : "them"}`,
		);
	}
}

export function refuseUnbrokeredLane(env: NodeJS.ProcessEnv): void {
	if (!usesOpenSesameCredentials(env)) return;
	throw new OpenSesameCredentialsError(
		"OPENSESAME_LANE_NOT_BROKERED",
		`credentials come from OpenSesame (HOBO_CREDENTIALS=${OPENSESAME_CREDENTIALS}, or a proxied run's command), but HOBO_PULUMI_LIVE selects the live Pulumi lane, which OpenSesame does not broker: it would deploy with whatever credentials Pulumi finds outside OpenSesame, so nothing was deployed. Unset HOBO_PULUMI_LIVE, or leave HOBO_CREDENTIALS unset to use the live lane`,
	);
}

export async function reportingCredentialRefusals(
	run: () => Promise<number>,
	stderr: Stderr = process.stderr,
): Promise<number> {
	try {
		return await run();
	} catch (error) {
		if (!(error instanceof OpenSesameCredentialsError)) throw error;
		stderr.write(`hobo: ${error.code}: ${error.message}\n`);
		return 1;
	}
}

export type RelaunchInput = Readonly<{
	argv: readonly string[];
	env: NodeJS.ProcessEnv;
	cwd: string;
	bin?: string | undefined;
	passEnv?: readonly string[] | undefined;
	stderr?: Stderr | undefined;
	tmpRoot?: string | undefined;
	leftOut?: readonly string[] | undefined;
}>;

export type RelaunchedProcess = Readonly<{
	execPath: string;
	execArgv: readonly string[];
	argv: readonly string[];
	env: NodeJS.ProcessEnv;
	cwd(): string;
}>;

export function relaunchInputFor(
	proc: RelaunchedProcess,
	bindingsDir: string = proc.cwd(),
): RelaunchInput {
	const options = nodeOptionsForRun({
		execArgv: proc.execArgv,
		nodeOptions: proc.env.NODE_OPTIONS,
		cwd: proc.cwd(),
	});
	const env: NodeJS.ProcessEnv = { ...proc.env };
	if (options.nodeOptions === undefined) delete env.NODE_OPTIONS;
	else env.NODE_OPTIONS = options.nodeOptions;
	return {
		argv: [proc.execPath, ...options.execArgv, ...proc.argv.slice(1)],
		env,
		cwd: bindingsDir,
		leftOut: options.left,
	};
}

export function workingDirOf(args: readonly string[], cwd: string): string {
	try {
		return parseArgv(args, { cwd }).cwd;
	} catch {
		return resolve(cwd);
	}
}

function readBindings(cwd: string): RunInput["bindings"] {
	const path = join(cwd, CREDENTIAL_BINDINGS_FILE);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (cause) {
		throw new OpenSesameCredentialsError(
			"OPENSESAME_BINDINGS_UNREADABLE",
			`HOBO_CREDENTIALS=${OPENSESAME_CREDENTIALS} needs ${path}: the connections and scopes to run under (references only, never a token) (${cause instanceof Error && "code" in cause ? String(cause.code) : "unreadable"})`,
		);
	}
	return parseCredentialBindings(parseJsonValue(text));
}

export async function relaunchUnderOpenSesame(
	input: RelaunchInput,
): Promise<number> {
	const stderr = input.stderr ?? process.stderr;
	const leftOut = input.leftOut ?? [];
	if (leftOut.length > 0) {
		stderr.write(
			`hobo: not passed to the run under OpenSesame: ${leftOut.join(", ")} (a Node option reaches it only when it reads no environment or code from disk)\n`,
		);
	}
	try {
		const outcome = await runProxied({
			bin: input.bin ?? "opensesame",
			bindings: readBindings(input.cwd),
			argv: input.argv,
			env: input.env,
			passEnv: input.passEnv ?? OPENSESAME_PASS_ENV,
			stderr,
			tmpRoot: input.tmpRoot,
		});
		const failure = outcomeError(outcome);
		if (failure !== undefined && failure.code !== "child_exit") {
			stderr.write(`hobo: ${failure.code}: ${failure.message}\n`);
		}
		return exitCodeOf(outcome);
	} catch (error) {
		if (
			error instanceof OpenSesameAdapterError ||
			error instanceof OpenSesameCredentialsError
		) {
			stderr.write(`hobo: ${error.code}: ${error.message}\n`);
			return 1;
		}
		throw error;
	}
}

export async function relaunchMcpUnderOpenSesame(
	input: RelaunchInput,
): Promise<number> {
	const passphrase = input.env.OPENSESAME_STORE_PASSWORD;
	if (passphrase === undefined || passphrase === "") {
		(input.stderr ?? process.stderr).write(
			`hobo: OPENSESAME_STORE_PASSWORD_REQUIRED: hobo-mcp under HOBO_CREDENTIALS=${OPENSESAME_CREDENTIALS} needs OPENSESAME_STORE_PASSWORD in its environment, because its stdin carries the MCP stream and OpenSesame would read the store passphrase from it; nothing was started. Set it in the MCP server's environment, or leave HOBO_CREDENTIALS unset\n`,
		);
		return 1;
	}
	return relaunchUnderOpenSesame(input);
}
