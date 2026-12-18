import { describe, expect, it } from "vitest";
import { observeToolLists } from "./support/mcp-tool-list-wire.mts";

describe("MCP tool-list wire observer", () => {
	it("forwards split request and response bytes unchanged and records only bounded metadata", async () => {
		const snapshots: unknown[] = [];
		const observer = observeToolLists((value) => snapshots.push(value));
		async function send(stream: typeof observer.input, value: string) {
			const chunks: Buffer[] = [];
			stream.on("data", (chunk: Buffer) => chunks.push(chunk));
			const ended = new Promise<void>((resolve, reject) => {
				stream.on("end", resolve);
				stream.on("error", reject);
			});
			const bytes = Buffer.from(value);
			for (let index = 0; index < bytes.length; index += 3)
				stream.write(bytes.subarray(index, index + 3));
			stream.end();
			await ended;
			return Buffer.concat(chunks).toString("utf8");
		}
		const request =
			'{"jsonrpc":"2.0","id":"private-marker","method":"tools/list"}\n';
		const response =
			'{"jsonrpc":"2.0","id":"private-marker","result":{"tools":[{"name":"secret-marker-λ"}]}}\n';
		expect(await send(observer.input, request)).toBe(request);
		expect(await send(observer.output, response)).toBe(response);
		expect(snapshots).toEqual([
			{ requests: 1, responses: 0, toolCount: null, errorCode: null },
			{ requests: 1, responses: 1, toolCount: 1, errorCode: null },
		]);
		expect(JSON.stringify(snapshots)).not.toContain("marker");
	});
});
