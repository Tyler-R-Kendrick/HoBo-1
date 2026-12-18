import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const Id = z.union([z.string(), z.number()]);
const Request = z.object({ id: Id, method: z.literal("tools/list") }).loose();
const Response = z
	.object({
		id: Id,
		result: z.object({ tools: z.array(z.unknown()) }).optional(),
		error: z.object({ code: z.number().int() }).optional(),
	})
	.loose();

export function observeToolLists(
	record: (value: {
		requests: number;
		responses: number;
		toolCount: number | null;
		errorCode: number | null;
	}) => void,
) {
	const pending = new Set<string>();
	const stats = {
		requests: 0,
		responses: 0,
		toolCount: null as number | null,
		errorCode: null as number | null,
	};
	const stream = (input: boolean) => {
		const decoder = new StringDecoder("utf8");
		let buffer = "";
		let dropped = false;
		return new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				for (const part of decoder.write(chunk).split(/(?<=\n)/u)) {
					if (!dropped) buffer += part;
					if (buffer.length > 1_048_576) {
						buffer = "";
						dropped = true;
					}
					if (!part.endsWith("\n")) continue;
					if (!dropped) {
						try {
							const parsed: unknown = JSON.parse(buffer);
							const request = input ? Request.safeParse(parsed) : undefined;
							const response = input ? undefined : Response.safeParse(parsed);
							if (request?.success) {
								pending.add(JSON.stringify(request.data.id));
								stats.requests++;
								record({ ...stats });
							}
							if (
								response?.success &&
								pending.delete(JSON.stringify(response.data.id))
							) {
								stats.responses++;
								stats.toolCount = response.data.result?.tools.length ?? null;
								stats.errorCode = response.data.error?.code ?? null;
								record({ ...stats });
							}
						} catch {
							buffer = "";
						}
					}
					buffer = "";
					dropped = false;
				}
				callback(null, chunk);
			},
		});
	};
	return { input: stream(true), output: stream(false) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const trace = process.argv[2];
	if (!trace) throw new Error("Missing MCP wire trace path");
	const observer = observeToolLists((value) =>
		writeFileSync(trace, JSON.stringify(value), { mode: 0o600 }),
	);
	const child = spawn(
		process.execPath,
		["--import", "./scripts/lib/ts-loader.mts", "apps/cli/src/bin/hobo-mcp.ts"],
		{ stdio: ["pipe", "pipe", "inherit"] },
	);
	process.stdin.pipe(observer.input).pipe(child.stdin);
	child.stdout.pipe(observer.output).pipe(process.stdout);
	for (const signal of ["SIGTERM", "SIGINT"] as const)
		process.on(signal, () => child.kill(signal));
	child.on("error", () => {
		process.exitCode = 1;
	});
	child.on("exit", (code) => {
		process.exitCode = code ?? 1;
	});
}
