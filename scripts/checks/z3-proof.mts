import {
	type ChildProcessWithoutNullStreams,
	spawn,
	spawnSync,
} from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { type Backend, type RunOutput, runProof } from "./smt.mts";

export const Z3_VERSION = "4.15.4";

export interface ProofRun {
	proof: string;
	env?: Record<string, string>;
	expect?: "proof" | "counterexample";
	label?: string;
	fails?: string;
}

export type ProofResult = RunOutput;

const DONE = "hobo-z3-done";

export function z3Binary(env: NodeJS.ProcessEnv = process.env): string {
	if (env.HOBO_Z3) return env.HOBO_Z3;
	const which = spawnSync("mise", ["which", "z3"], { encoding: "utf8", env });
	const resolved = which.status === 0 ? which.stdout.trim() : "";
	return resolved || "z3";
}

export class Z3Process implements Backend {
	private readonly child: ChildProcessWithoutNullStreams;
	private buffer = "";
	private failure?: Error;
	private waiting?:
		| {
				resolve: (text: string) => void;
				reject: (error: Error) => void;
		  }
		| undefined;

	constructor(binary = z3Binary()) {
		this.child = spawn(binary, ["-in", "-smt2"], { stdio: "pipe" });
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => {
			this.buffer += chunk;
			this.drain();
		});
		this.child.stderr.on("data", (chunk: Buffer) => {
			this.buffer += chunk.toString("utf8");
		});
		this.child.on("error", (error) => this.fail(error));
		this.child.on("exit", (code) =>
			this.fail(new Error(`z3 exited (${code})`)),
		);
		this.child.stdin.on("error", (error) => this.fail(error));
	}

	private fail(error: Error): void {
		this.failure ??= error;
		this.waiting?.reject(this.failure);
		this.waiting = undefined;
	}

	private drain(): void {
		const end = this.buffer.indexOf(`${DONE}\n`);
		if (end < 0 || !this.waiting) return;
		const text = this.buffer.slice(0, end);
		this.buffer = this.buffer.slice(end + DONE.length + 1);
		const { resolve, reject } = this.waiting;
		this.waiting = undefined;
		if (/^\(error /mu.test(text))
			reject(new Error(`z3 rejected the query: ${text.trim()}`));
		else resolve(text);
	}

	run(commands: string): Promise<string> {
		if (this.failure) return Promise.reject(this.failure);
		return new Promise((resolve, reject) => {
			this.waiting = { resolve, reject };
			this.child.stdin.write(`${commands}\n(echo "${DONE}")\n`);
			this.drain();
		});
	}

	async version(): Promise<string> {
		const answer = await this.run("(get-info :version)");
		return /"([^"]+)"/u.exec(answer)?.[1] ?? answer.trim();
	}

	close(): void {
		this.child.stdin.end();
		this.child.kill();
	}
}

export async function pinnedZ3(binary?: string): Promise<Z3Process> {
	const z3 = new Z3Process(binary);
	let version: string;
	try {
		version = await z3.version();
	} catch (error) {
		z3.close();
		throw new Error(
			`expected Z3 ${Z3_VERSION}; install it with \`mise install\` (${error instanceof Error ? error.message : error})`,
		);
	}
	if (version !== Z3_VERSION) {
		z3.close();
		throw new Error(`expected Z3 ${Z3_VERSION}, got ${version}`);
	}
	return z3;
}

export async function runProofs(
	runs: readonly ProofRun[],
	baseEnv: Record<string, string | undefined>,
	backend: Backend,
): Promise<ProofResult[]> {
	const results: ProofResult[] = [];
	for (const run of runs) {
		const module = (await import(pathToFileURL(run.proof).href)) as {
			default: () => Promise<void>;
		};
		results.push(
			await runProof(module.default, { ...baseEnv, ...run.env }, backend),
		);
	}
	return results;
}

export function verdict(run: ProofRun, result: ProofResult): boolean {
	return run.expect === "counterexample"
		? result.status !== 0 &&
				/^FAIL /mu.test(result.stdout) &&
				result.stdout.includes(run.fails ?? "FAIL ")
		: result.status === 0;
}

export function mutants(
	proof: string,
	variable: string,
	values: readonly string[],
	fails?: (value: string) => string,
): ProofRun[] {
	return values.map((value) => {
		const run: ProofRun = {
			proof,
			env: { [variable]: value },
			expect: "counterexample",
			label: value,
		};
		if (fails) run.fails = fails(value);
		return run;
	});
}

export async function checkProofs(
	runs: readonly ProofRun[],
	options: { unset?: readonly string[] } = {},
): Promise<boolean> {
	const unset = new Set(options.unset);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !unset.has(key)),
	);
	const z3 = await pinnedZ3();
	try {
		const results = await runProofs(runs, env, z3);
		let passed = true;
		for (const [index, run] of runs.entries()) {
			const result = results[index];
			if (!result) throw new Error(`missing Z3 proof result ${index}`);
			const name = run.label ?? path.basename(run.proof);
			const ok = verdict(run, result);
			if (run.expect === "counterexample") {
				process.stdout.write(
					ok
						? `Expected proof counterexample: ${name}\n`
						: `${result.stdout}${result.stderr}Missing proof counterexample: ${name}\n`,
				);
			} else {
				process.stdout.write(result.stdout);
				process.stderr.write(result.stderr);
				if (!ok) process.stdout.write(`Proof failed: ${name}\n`);
			}
			if (!ok) passed = false;
		}
		if (!passed) process.exitCode = 1;
		return passed;
	} finally {
		z3.close();
	}
}
