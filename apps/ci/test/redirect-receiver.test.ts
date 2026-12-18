import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { openTunnel, tunnelCommand } from "../src/index.js";

function printing(line: string) {
	const child = Object.assign(new EventEmitter(), {
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: () => true,
	});
	queueMicrotask(() => {
		child.stderr.write(line);
		setImmediate(() => child.emit("exit", 1));
	});
	return child;
}

const egress = { proxy: undefined, noProxy: undefined, caFile: undefined };

describe("cloudflared quick tunnel", () => {
	it("takes only the printed tunnel address, never Cloudflare's API host from an error", async () => {
		await expect(
			openTunnel(tunnelCommand("cloudflared", 8080, {}), {
				egress,
				env: {},
				spawn: () =>
					printing(
						'ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: i/o timeout\n',
					),
			}),
		).rejects.toMatchObject({ code: "HOBO_REDIRECT_RECEIVER_FAILED" });
		const tunnel = await openTunnel(tunnelCommand("cloudflared", 8080, {}), {
			egress,
			env: {},
			spawn: () =>
				printing(
					"INF |  https://brave-otter-fluent-sky.trycloudflare.com  |\n",
				),
		});
		expect(tunnel.publicOrigin).toBe(
			"https://brave-otter-fluent-sky.trycloudflare.com",
		);
	});
});
