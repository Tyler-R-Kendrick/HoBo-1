import { createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindle } from "@hobo/bindles";
import { afterEach, expect, it } from "vitest";
import { isJsonObject, type JsonObject, parseJsonValue } from "../src/json.js";
import {
	loadContainerPlan,
	matchContainerGraph,
	readContainerApproval,
	socketPath,
} from "../src/local-container-plan.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

function digest(bytes: string) {
	return createHash("sha256").update(bytes).digest("hex");
}

const images = { web: `sha256:${digest("web")}`, db: `sha256:${digest("db")}` };
const endpoints = { http: { port: 8080, external: true } };
const definition = bindle("private-service", (b) => {
	const db = b.container({ image: images.db });
	const web = b.container({ image: images.web, endpoints }).dependsOn(db);
	return { db, web };
});

function mount(source: string, target: string) {
	return {
		type: "bind",
		source,
		target,
		read_only: true,
		bind: { create_host_path: false },
	};
}

const config = mount("./config.txt", "/app/config");
const asset = mount("${DATA_FILE}", "/app/data");
const socket = mount(socketPath, socketPath);
const healthcheck = {
	test: ["CMD", "ready"],
	interval: "5s",
	timeout: "2s",
	retries: 3,
};
const web = {
	healthcheck,
	image: images.web,
	pull_policy: "never",
	ports: ["127.0.0.1:8080:8080"],
	networks: ["entry", "internal"],
	depends_on: { db: { condition: "service_healthy" } },
	volumes: [config, asset],
	environment: {
		PASSWORD: "${DB_PASSWORD}",
		PROJECT: "${COMPOSE_PROJECT_NAME}",
	},
};
const db = {
	image: images.db,
	pull_policy: "never",
	networks: ["internal"],
	volumes: [{ type: "volume", source: "state", target: "/var/lib/db" }],
	healthcheck,
};
const plan = {
	services: { web, db },
	networks: { entry: {}, internal: { internal: true } },
	volumes: { state: {} },
};

async function fixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "hobo-plan-")));
	roots.push(root);
	const project = join(root, "project");
	const home = join(root, "owner");
	const approvals = join(home, "local-containers");
	const snapshot = join(project, ".hobo", "snapshot");
	await mkdir(snapshot, { recursive: true, mode: 0o700 });
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	const file = join(approvals, `${digest(project)}.json`);
	const compose = join(snapshot, "local.compose.json");
	const data = join(root, "data.txt");
	const local = join(snapshot, "config.txt");
	await writeFile(data, "owner data");
	await writeFile(local, "project config");
	async function approve(services: JsonObject, overrides: JsonObject = {}) {
		const raw = JSON.stringify({ ...plan, services });
		await writeFile(compose, raw);
		const policy = JSON.stringify({
			schemaVersion: "hobo.local-containers/v1",
			projectDir: project,
			composeSha256: digest(raw),
			images,
			assets: { DATA_FILE: { path: data, sha256: digest("owner data") } },
			files: { "./config.txt": digest("project config") },
			secrets: { DB_PASSWORD: "hex" },
			...overrides,
		});
		await writeFile(file, policy, { mode: 0o600 });
		return policy;
	}
	const policy = await approve(plan.services);
	return {
		snapshot,
		project,
		file,
		approvals,
		compose,
		data,
		local,
		approve,
		policy,
		read: () => readContainerApproval(project, home),
		load: () => loadContainerPlan(project, home, snapshot, definition),
	};
}

it("resolves the exact owner policy, dependency graph and read-only files for one loopback endpoint", async () => {
	const app = await fixture();
	const result = await app.load();
	expect(result.digest).toBe(`sha256:${digest(app.policy)}`);
	expect(result.projectName).toBe(`hobo-${digest(app.project).slice(0, 20)}`);
	expect(result.endpoint).toEqual({ name: "web", port: 8080 });
	expect(result.plan.services.web?.volumes).toEqual([
		mount(app.local, config.target),
		mount(app.data, asset.target),
	]);
	expect(result.plan.services.db?.volumes).toEqual(db.volumes);
});

it("binds every declared service, dependency, image reference and published port to the Bindle", async () => {
	const { load } = await fixture();
	const { plan: parsed } = await load();
	const mismatches = [
		bindle("unrelated", (b) => ({
			web: b.container({ image: images.web, endpoints }),
		})),
		bindle("independent", (b) => ({
			db: b.container({ image: images.db }),
			web: b.container({ image: images.web, endpoints }),
		})),
		bindle("injected", (b) => {
			const db = b.container({ image: images.db, env: { DEBUG: "true" } });
			return {
				db,
				web: b.container({ image: images.web, endpoints }).dependsOn(db),
			};
		}),
	];
	for (const changed of mismatches) {
		expect(
			() => matchContainerGraph(changed, parsed, images),
			changed.name,
		).toThrow();
	}
	expect(() =>
		matchContainerGraph(definition, parsed, { web: images.web }),
	).toThrow();
});

it("refuses approval records for a different project or compose revision", async () => {
	const app = await fixture();
	await app.approve(plan.services, { projectDir: app.snapshot });
	await expect(app.load()).rejects.toThrow();
	await app.approve(plan.services);
	await writeFile(app.compose, JSON.stringify(plan, null, 2));
	await expect(app.load()).rejects.toThrow();
});

it.each(["file", "approvals"] as const)(
	"requires owner-only permissions on the approval %s",
	async (key) => {
		const app = await fixture();
		await chmod(app[key], key === "file" ? 0o640 : 0o750);
		await expect(app.load()).rejects.toThrow();
	},
);

it.each(["local", "data", "file"] as const)(
	"refuses symlink substitution even when the %s bytes match",
	async (key) => {
		const app = await fixture();
		const original = app[key];
		const saved = `${original}.saved`;
		await rename(original, saved);
		await symlink(saved, original);
		await expect(app.load()).rejects.toThrow();
	},
);

it.each(["local", "data"] as const)(
	"checks the approved contents of the %s file",
	async (key) => {
		const app = await fixture();
		await writeFile(app[key], "different");
		await expect(app.load()).rejects.toThrow();
	},
);

it.each<[string, JsonObject]>([
	["changed image", { image: images.db }],
	["unapproved port", { ports: ["127.0.0.1:8081:8080"] }],
	["public listener", { ports: ["0.0.0.0:8080:8080"] }],
	["extra listener", { ports: [...web.ports, "127.0.0.1:9000:9000"] }],
	["unknown network", { networks: ["elsewhere"] }],
	["inherited network", { networks: ["constructor"] }],
	["privileged service", { privileged: true }],
	["host network", { network_mode: "host" }],
	["additional capabilities", { cap_add: ["SYS_ADMIN"] }],
	["image pull", { pull_policy: "always" }],
	["writable bind", { volumes: [{ ...config, read_only: false }, asset] }],
	[
		"implicit host creation",
		{ volumes: [{ ...config, bind: { create_host_path: true } }, asset] },
	],
	["invalid health probe", { healthcheck: null }],
	[
		"undeclared storage",
		{
			volumes: [
				config,
				asset,
				{ type: "volume", source: "unknown", target: "/extra" },
			],
		},
	],
	[
		"unknown credential",
		{ environment: { ...web.environment, OTHER: "${UNKNOWN}" } },
	],
	[
		"ambient interpolation",
		{ environment: { ...web.environment, OTHER: "$HOME" } },
	],
	["omitted credential", { environment: {} }],
])("rejects %s even when the compose hash matches", async (_label, changed) => {
	const app = await fixture();
	await app.approve({ web: { ...web, ...changed }, db });
	await expect(app.load()).rejects.toThrow();
});

it("refuses direct host mounts and paths outside the approved snapshot", async () => {
	const app = await fixture();
	const escaped = "./../outside";
	await writeFile(join(app.snapshot, escaped), "external");
	for (const source of [app.data, escaped]) {
		await app.approve(
			{
				web: { ...web, volumes: [asset, config, mount(source, "/extra")] },
				db,
			},
			source === escaped
				? {
						files: {
							"./config.txt": digest("project config"),
							[escaped]: digest("external"),
						},
					}
				: {},
		);
		await expect(app.load()).rejects.toThrow();
	}
});

it("refuses a different local image ID for a Bindle pinned by ID", async () => {
	const app = await fixture();
	await app.approve(plan.services, { images: { ...images, db: images.web } });
	await expect(app.load()).rejects.toThrow();
});

it("requires private dependencies and immutable owner image IDs", async () => {
	const app = await fixture();
	await app.approve({ web, db: { ...db, networks: ["entry"] } });
	await expect(app.load()).rejects.toThrow();
	await app.approve(plan.services, { images: { ...images, db: "db:latest" } });
	await expect(app.load()).rejects.toThrow();
});

it("grants the Docker socket only to the designated private hardened service", async () => {
	const app = await fixture();
	const hardened = {
		...db,
		read_only: true,
		cap_drop: ["ALL"],
		security_opt: ["no-new-privileges:true"],
		volumes: [socket],
	};
	const policy = { socketService: "db" };
	await app.approve({ web, db: hardened }, policy);
	await expect(app.load()).resolves.toMatchObject({
		endpoint: { name: "web" },
	});
	await app.approve({ web, db: hardened });
	await expect(app.load()).rejects.toThrow();
	for (const override of [
		{ read_only: false },
		{ cap_drop: [] },
		{ security_opt: [] },
		{ volumes: [socket, socket] },
	]) {
		await app.approve({ web, db: { ...hardened, ...override } }, policy);
		await expect(app.load()).rejects.toThrow();
	}
});

it("preserves owner JSON map fields, optional socket scope and the exact approved bytes", async () => {
	const app = await fixture();
	const scopes: JsonObject[] = [{}, { socketService: "db" }];
	for (const scope of scopes) {
		const policy = await app.approve(plan.services, scope);
		const bytes = `\n${policy}\n`;
		await writeFile(app.file, bytes);
		const result = await app.read();
		expect(result.approval).toStrictEqual(parseJsonValue(policy));
		expect(result.digest).toBe(`sha256:${digest(bytes)}`);
	}
});

it.each<[string, JsonObject]>([
	[
		"alternate protobuf spelling",
		{ schema_version: "hobo.local-containers/v1" },
	],
	["unknown fields", { override: true }],
	["invalid image name", { images: { WEB: images.web } }],
	[
		"invalid asset name",
		{ assets: { file: { path: "/model", sha256: digest("model") } } },
	],
	[
		"malformed nested hash",
		{ assets: { MODEL: { path: "/model", sha256: "123" } } },
	],
	[
		"extra asset field",
		{
			assets: {
				MODEL: { path: "/model", sha256: digest("model"), mutate: true },
			},
		},
	],
	["unapproved encoding", { secrets: { LOGIN: "utf8" } }],
	["invalid credential name", { secrets: { password: "hex" } }],
	["null socket service", { socketService: null }],
	["empty socket service", { socketService: "" }],
	["invalid file digest", { files: { "./config.txt": "changed" } }],
])("rejects %s at owner approval read", async (_name, change) => {
	const app = await fixture();
	await app.approve(plan.services, change);
	await expect(app.read()).rejects.toThrow();
});

it("requires the policy version and explicitly empty maps on the wire", async () => {
	const app = await fixture();
	const record = parseJsonValue(app.policy);
	if (!isJsonObject(record)) throw new Error("Invalid owner fixture");
	for (const key of ["schemaVersion", "assets", "secrets", "images", "files"]) {
		const remaining = Object.fromEntries(
			Object.entries(record).filter(([name]) => name !== key),
		);
		await writeFile(app.file, JSON.stringify(remaining));
		await expect(app.read(), key).rejects.toThrow();
	}
});
