import { once } from "node:events";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerGrant } from "../src/owner-grant.js";
import { startOwnerService } from "../src/owner-service.js";
import { ownerTransport } from "../src/owner-transport.js";
import { supportsOwnerGuard } from "./support/owner-guard-support.js";

const binding = {
	kind: "bitwarden-oidc",
	endpoint: "https://owner.example.com",
	vercelTeamId: "team_T",
	vercelTeamSlug: "acme",
	vercelProjectId: "prj_P",
	vercelProjectName: "relay",
	environment: "production",
} as const;
describe.skipIf(process.platform !== "linux" || !supportsOwnerGuard())(
	"owner host",
	() => {
		let root: string, runtime: string, state: string, config: string;
		beforeEach(async () => {
			root = await realpath(await mkdtemp(join(tmpdir(), "owner-service-")));
			vi.stubEnv("XDG_STATE_HOME", root);
			vi.stubEnv("XDG_CONFIG_HOME", root);
			runtime = join(root, "run");
			state = join(root, "state");
			config = join(root, "binding.json");
			await mkdir(runtime);
			await chmod(runtime, 0o710);
			await mkdir(state, { mode: 0o700 });
			await writeFile(config, JSON.stringify(binding));
		});
		afterEach(async () => {
			vi.unstubAllEnvs();
			await rm(root, { recursive: true, force: true });
		});
		const read = (
			auth = "",
			path = "/v1/hobo/relay-config",
			host = "owner.example.com",
		) =>
			new Promise<number | undefined>((resolve, reject) => {
				const req = request(
					{
						socketPath: join(runtime, "reader.sock"),
						path,
						headers: { Host: host, Authorization: auth },
						agent: false,
					},
					(res) => {
						res.resume();
						resolve(res.statusCode);
					},
				);
				req.on("error", reject);
				req.end();
			});
		const token = (iat: number) =>
			`Bearer test.${Buffer.from(JSON.stringify({ iat })).toString("base64url")}.fixture`;
		it("binds a completed receipt to the owner scope and target and rejects tampering", async () => {
			const grant = ownerGrant(state, root, binding);
			expect(grant.read("selected")).toBeUndefined();
			grant.save("dpl_abc", "selected");
			expect(() => grant.read("other")).toThrow();
			expect(ownerGrant(state, root, binding).read("selected")).toBe("dpl_abc");
			expect(() =>
				ownerGrant(state, root, {
					...binding,
					vercelProjectId: "prj_Z",
				}).read("selected"),
			).toThrow();
			const file = join(state, "production.json");
			expect((await stat(file)).mode & 0o777).toBe(0o600);
			await writeFile(
				file,
				(await readFile(file, "utf8")).replace("dpl_abc", "dpl_xyz"),
			);
			expect(() => grant.read("selected")).toThrow();
		});
		it("rejects old tokens and wrong routes before projection and requires private runtime ownership", async () => {
			const project = vi.fn(async () => Response.json({}));
			const options = {
				directory: runtime,
				origin: binding.endpoint,
				read: project,
				control: async () => {},
			};
			await chmod(runtime, 0o755);
			await expect(ownerTransport(options)).rejects.toThrow();
			await chmod(runtime, 0o710);
			const stop = await ownerTransport(options);
			try {
				expect(await read()).toBe(401);
				expect(await read(token(1))).toBe(403);
				expect(await read("", "/v1/hobo/relay-config?extra")).toBe(404);
				expect(await read("", undefined, "another.example.com")).toBe(404);
				expect(project).not.toHaveBeenCalled();
				expect(await read(token(Math.floor(Date.now() / 1000) + 1))).toBe(200);
				expect(project).toHaveBeenCalledTimes(1);
			} finally {
				await stop();
			}
		});
		it("keeps MCP private and reconnectable with an unconfigured reader across restarts", async () => {
			for (let i = 0; i < 2; i++) {
				const stop = await startOwnerService(root, config, runtime, state);
				try {
					const path = join(runtime, "control.sock");
					expect((await stat(path)).mode & 0o777).toBe(0o600);
					expect((await stat(join(runtime, "reader.sock"))).mode & 0o777).toBe(
						0o660,
					);
					for (let j = 0; j < 2; j++) {
						const sock = connect(path);
						try {
							await once(sock, "connect");
							sock.write(
								`${JSON.stringify({ jsonrpc: "2.0", id: j + 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } })}\n`,
							);
							const [data] = await once(sock, "data");
							expect(JSON.parse(data.toString())).toMatchObject({
								id: j + 1,
								result: { serverInfo: {} },
							});
						} finally {
							sock.end();
							await once(sock, "close");
						}
						expect(await read(token(Math.floor(Date.now() / 1000) + 1))).toBe(
							503,
						);
					}
				} finally {
					await stop();
				}
			}
		});
	},
);
