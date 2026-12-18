import { describe, expect, it, vi } from "vitest";
import { parseLocalContainerApproval } from "../src/_generated/cue/localcontainers/parse.js";
import { parseJsonValue } from "../src/json.js";
import { localContainerEngine } from "../src/local-container-engine.js";
import type { LocalContainerPlan } from "../src/local-container-plan.js";

const snapshot = "/fixture/approved";
const projectName = `hobo-${"a".repeat(20)}`;
const digest = `sha256:${"b".repeat(64)}` as const;
const images = {
	web: `sha256:${"c".repeat(64)}`,
	db: `sha256:${"d".repeat(64)}`,
};
const healthy = [
	{
		name: "web",
		id: "1".repeat(64),
		image: images.web,
		approval: digest,
		healthy: true,
	},
	{
		name: "db",
		id: "2".repeat(64),
		image: images.db,
		approval: digest,
		healthy: true,
	},
];
const endpoint = { name: "web", port: 8080 };
const pinned = "registry.invalid/web:1";
const database = `registry.invalid/db@sha256:${"e".repeat(64)}`;
const healthcheck = {
	test: ["CMD", "ready"],
	interval: "5s",
	timeout: "2s",
	retries: 3,
};
const plan: LocalContainerPlan = {
	projectName,
	digest,
	endpoint,
	id: "a".repeat(64),
	approval: parseLocalContainerApproval({
		schemaVersion: "hobo.local-containers/v1",
		projectDir: "/fixture",
		composeSha256: "f".repeat(64),
		images,
		assets: {},
		files: {},
		secrets: { DB_PASSWORD: "hex" },
	}),
	plan: {
		services: {
			web: {
				image: pinned,
				pull_policy: "never",
				healthcheck,
				ports: ["127.0.0.1:8080:8080"],
				networks: ["entry", "internal"],
				environment: {
					PROJECT: "${COMPOSE_PROJECT_NAME}",
					PASSWORD: "${DB_PASSWORD}",
				},
				depends_on: { db: { condition: "service_healthy" } },
			},
			db: {
				image: database,
				pull_policy: "never",
				healthcheck,
				networks: ["internal"],
				volumes: [{ type: "volume", source: "data", target: "/var/lib/db" }],
			},
		},
		networks: { entry: {}, internal: { internal: true } },
		volumes: { data: {} },
	},
};

type Member = {
	name: string;
	id: string;
	image: string;
	approval: string;
	healthy: boolean;
};
const password = "17".repeat(32);
function fixture() {
	const before: Member[] = [];
	const state = {
		imageIds: [images.web, images.db],
		before,
		active: healthy.map((item): Member => ({ ...item })),
		running: false,
		failAfterCreate: false,
		incompleteShutdown: false,
		port: "127.0.0.1:8080",
		status: 200,
	};
	const commands: string[][] = [];
	const compose: Array<{ args: readonly string[]; stdin: string }> = [];
	const run = async (args: readonly string[], stdin?: string) => {
		commands.push([...args]);
		const current = state.running ? state.active : state.before;
		switch (args[0]) {
			case "image":
				return state.imageIds.join("\n");
			case "ps":
				return current.map((member) => member.id).join("\n");
			case "inspect":
				return current.map((member) => JSON.stringify(member)).join("\n");
			case "port":
				return state.port;
			case "compose":
				if (!stdin) throw new Error("Missing Compose input");
				compose.push({ args, stdin });
				if (args.includes("up")) {
					state.running = true;
					if (state.failAfterCreate) throw new Error("Interrupted startup");
				} else if (args.includes("down")) {
					state.running = state.incompleteShutdown;
				} else throw new Error("Unexpected Compose operation");
				return "";
			default:
				throw new Error("Unexpected engine command");
		}
	};
	const http = vi.fn(
		async (_url: RequestInfo | URL, _init?: RequestInit) =>
			new Response(null, { status: state.status }),
	);
	const engine = localContainerEngine(
		plan,
		snapshot,
		{ DB_PASSWORD: password },
		{ run, fetch: http },
	);
	return { state, commands, compose, http, engine };
}

describe("local container lifecycle", () => {
	it("starts only verified immutable images with private stdin, no build or pull, and preserves volumes on shutdown", async () => {
		const { engine, commands, compose, http, state } = fixture();
		await expect(engine.start()).resolves.toMatchObject({ status: 200 });
		expect(commands[0]?.slice(-2)).toEqual([pinned, database]);
		expect(commands[0]?.slice(0, 2)).toEqual(["image", "inspect"]);
		expect(compose).toHaveLength(1);
		const up = compose[0];
		if (!up) throw new Error("Missing startup");
		expect(up.args.slice(0, 9)).toEqual([
			"compose",
			"--env-file",
			"/dev/null",
			"--project-directory",
			snapshot,
			"--project-name",
			projectName,
			"--file",
			"-",
		]);
		expect(up.args).toEqual(
			expect.arrayContaining([
				"up",
				"--detach",
				"--wait",
				"--no-build",
				"--pull",
			]),
		);
		expect(up.args[up.args.indexOf("--pull") + 1]).toBe("never");
		expect(parseJsonValue(up.stdin)).toMatchObject({
			services: {
				web: {
					image: images.web,
					environment: { PROJECT: projectName, PASSWORD: password },
					labels: { "io.hobo.approval": digest },
				},
				db: { image: images.db, labels: { "io.hobo.approval": digest } },
			},
		});
		expect(engine.primaryUrl).toBe("http://127.0.0.1:8080");
		expect(http).toHaveBeenCalledWith(
			engine.primaryUrl,
			expect.objectContaining({ redirect: "manual" }),
		);
		await expect(engine.check()).resolves.toBe(true);
		await engine.close();
		expect(compose).toHaveLength(2);
		expect(compose[1]?.args).toContain("down");
		expect(compose[1]?.args).not.toContain("--volumes");
		expect(compose[1]?.args).not.toContain("-v");
		expect(state.running).toBe(false);
		expect(commands.flat().join(" ")).not.toContain(password);
		for (const args of commands.filter((args) => args[0] === "ps")) {
			expect(args).toContain(`label=com.docker.compose.project=${projectName}`);
		}
	});

	it.each([
		["reordered", [images.db, images.web]],
		["missing", [images.web]],
		["extra", [images.web, images.db, images.db]],
	] as const)(
		"refuses %s resolved image IDs before any mutation",
		async (_label, ids) => {
			const { state, engine, compose, http } = fixture();
			state.imageIds = [...ids];
			await expect(engine.start()).rejects.toThrow("image identity mismatch");
			expect(compose).toEqual([]);
			expect(http).not.toHaveBeenCalled();
		},
	);

	it.each(["approval", "image", "duplicate"] as const)(
		"does not adopt or stop a conflicting project with a mismatched %s",
		async (reason) => {
			const { state, engine, compose } = fixture();
			const member = state.active[0];
			if (!member) throw new Error("Missing member");
			state.before =
				reason === "duplicate"
					? [member, member]
					: [{ ...member, [reason]: images.db }];
			await expect(engine.start()).rejects.toThrow("membership");
			expect(compose).toEqual([]);
		},
	);

	it.each(["compose", "health", "binding", "http"] as const)(
		"rolls back an owned startup after %s failure",
		async (reason) => {
			const { state, engine, compose, http } = fixture();
			if (reason === "compose") state.failAfterCreate = true;
			if (reason === "binding") state.port = "0.0.0.0:8080";
			if (reason === "health")
				state.active = state.active.map((member) => ({
					...member,
					healthy: false,
				}));
			if (reason === "http") state.status = 503;
			await expect(engine.start()).rejects.toThrow();
			expect(compose).toHaveLength(2);
			expect(compose[1]?.args).toContain("down");
			expect(state.running).toBe(false);
			expect(http).toHaveBeenCalledTimes(reason === "http" ? 1 : 0);
		},
	);

	it("refuses destructive rollback after a foreign member appears during interrupted startup", async () => {
		const { state, engine, compose } = fixture();
		state.failAfterCreate = true;
		state.active = state.active.map((member) => ({
			...member,
			approval: images.db,
		}));
		await expect(engine.start()).rejects.toThrow("membership");
		expect(compose).toHaveLength(1);
		expect(compose[0]?.args).toContain("up");
	});

	it("rechecks all members, loopback and HTTP and refuses to delete a replacement", async () => {
		const { state, engine, compose } = fixture();
		await engine.start();
		state.status = 503;
		await expect(engine.check()).resolves.toBe(false);
		state.status = 200;
		state.port = "127.0.0.1:8888";
		await expect(engine.check()).resolves.toBe(false);
		state.port = "127.0.0.1:8080";
		const db = state.active.pop();
		if (!db) throw new Error("Missing database");
		await expect(engine.check()).resolves.toBe(false);
		state.active.push(db);
		db.healthy = false;
		await expect(engine.check()).resolves.toBe(false);
		db.healthy = true;
		await expect(engine.check()).resolves.toBe(true);
		db.id = "3".repeat(64);
		await expect(engine.check()).resolves.toBe(false);
		await expect(engine.close()).rejects.toThrow("identity changed");
		expect(compose).toHaveLength(1);
	});

	it("reports incomplete shutdown while owned containers remain", async () => {
		const { state, engine } = fixture();
		await engine.start();
		state.incompleteShutdown = true;
		await expect(engine.close()).rejects.toThrow("shutdown is incomplete");
	});
});
