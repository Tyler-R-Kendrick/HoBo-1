#!/usr/bin/env node
import { createInterface } from "node:readline";
import { PassThrough, Writable } from "node:stream";

import { z } from "zod";

import { initializeResult, OPENSESAME_CREDENTIALS } from "../mcp-handshake.js";
import { prepareSourceWorkspace } from "../mcp-source-workspace.js";

const Initialize = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number()]),
	method: z.literal("initialize"),
	params: z
		.object({ protocolVersion: z.string().optional() })
		.loose()
		.optional(),
});

const InitializeAnswer = z.object({
	id: z.union([z.string(), z.number(), z.null()]),
	method: z.undefined().optional(),
	result: z.object({ serverInfo: z.record(z.string(), z.json()) }).loose(),
});

const parsed = <T>(schema: z.ZodType<T>, line: string): T | undefined => {
	try {
		const result = schema.safeParse(JSON.parse(line));
		return result.success ? result.data : undefined;
	} catch {
		return undefined;
	}
};

async function main(): Promise<number> {
	if (process.env.HOBO_CREDENTIALS === OPENSESAME_CREDENTIALS)
		return (await import("../mcp-serve.js")).runHoboMcp();
	const toServer = new PassThrough();
	const hostGone = new AbortController();
	let answered: string | undefined;
	const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
	lines.on("line", (line) => {
		const initialize =
			answered === undefined ? parsed(Initialize, line) : undefined;
		if (initialize !== undefined) {
			answered = String(initialize.id);
			process.stdout.write(
				`${JSON.stringify({
					jsonrpc: "2.0",
					id: initialize.id,
					result: initializeResult(initialize.params?.protocolVersion, true),
				})}\n`,
			);
		}
		toServer.write(`${line}\n`);
	});
	lines.on("close", () => {
		hostGone.abort();
		toServer.end();
	});

	let pending = "";
	let dropped = false;
	const fromServer = new Writable({
		write(chunk: Buffer | string, _encoding, done) {
			pending += chunk.toString();
			for (
				let nl = pending.indexOf("\n");
				nl !== -1;
				nl = pending.indexOf("\n")
			) {
				const line = pending.slice(0, nl + 1);
				pending = pending.slice(nl + 1);
				const response = dropped ? undefined : parsed(InitializeAnswer, line);
				if (response !== undefined && String(response.id) === answered) {
					dropped = true;
					continue;
				}
				process.stdout.write(line);
			}
			done();
		},
	});
	try {
		await prepareSourceWorkspace(import.meta.url, hostGone.signal);
		const { serveHoboMcpOn } = await import("../mcp-serve.js");
		return await serveHoboMcpOn({ input: toServer, output: fromServer });
	} catch (error) {
		process.stderr.write(
			`hobo-mcp: the server did not start: ${error instanceof Error ? error.message : "unknown error"}\n`,
		);
		return 1;
	} finally {
		lines.close();
		process.stdin.destroy();
	}
}

process.exitCode = await main();
