import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const helloBindle = fileURLToPath(
	new URL("../../../examples/hello-bindle", import.meta.url),
);

const Reply = z.object({
	id: z.number(),
	result: z
		.object({ content: z.array(z.object({ text: z.string() })).optional() })
		.optional(),
});
const Envelope = z.object({ code: z.string(), message: z.string() });

type McpRequest =
	| Readonly<{
			method: "initialize";
			params: Readonly<{
				protocolVersion: string;
				clientInfo: Readonly<{ name: string; version: string }>;
			}>;
	  }>
	| Readonly<{
			method: "tools/call";
			params: Readonly<{
				name: string;
				arguments: Readonly<{ cwd: string; args: readonly string[] }>;
			}>;
	  }>;

const started: ChildProcess[] = [];
const homes: string[] = [];

afterEach(async () => {
	for (const child of started.splice(0)) child.kill("SIGKILL");
	for (const home of homes.splice(0))
		await rm(home, { recursive: true, force: true });
});

function rpcOver(child: ChildProcess) {
	const waiting = new Map<number, (reply: z.infer<typeof Reply>) => void>();
	let buffer = "";
	child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
		buffer += chunk;
		for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			const parsed = Reply.safeParse(JSON.parse(line));
			if (parsed.success) waiting.get(parsed.data.id)?.(parsed.data);
		}
	});
	let next = 0;
	return (request: McpRequest) =>
		new Promise<z.infer<typeof Reply>>((resolve) => {
			next += 1;
			waiting.set(next, resolve);
			child.stdin?.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: next, ...request })}\n`,
			);
		});
}

describe("hobo-mcp loads TypeScript Bindle sources", () => {
	it("plans a Bindle whose .ts sources import each other by .js", async () => {
		const home = await mkdtemp(join(tmpdir(), "hobo-mcp-ts-bindle-"));
		homes.push(home);
		const child = spawn(process.execPath, ["dist/bin/hobo-mcp.js"], {
			cwd: packageDir,
			stdio: ["pipe", "pipe", "ignore"],
			env: {
				PATH: process.env.PATH,
				HOME: home,
				HOBO_HOME: join(home, ".hobo"),
			},
		});
		started.push(child);
		const rpc = rpcOver(child);
		await rpc({
			method: "initialize",
			params: {
				protocolVersion: "2025-06-18",
				clientInfo: { name: "test", version: "0" },
			},
		});
		const reply = await rpc({
			method: "tools/call",
			params: { name: "plan", arguments: { cwd: helloBindle, args: [] } },
		});
		const text = reply.result?.content?.[0]?.text ?? "{}";
		const envelope = Envelope.parse(JSON.parse(text));
		expect(envelope.code, envelope.message).toBe("HOBO_OK");
	}, 60_000);
});
