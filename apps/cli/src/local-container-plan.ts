import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fromJson, toJson } from "@bufbuild/protobuf";
import type { BindleDefinition } from "@hobo-labs/sdk";
import { z } from "zod";
import {
	type ParsedLocalContainerApproval,
	parseLocalContainerApproval,
} from "./_generated/cue/localcontainers/parse.js";
import { LocalContainerApprovalSchema } from "./_generated/local_container_approval_pb.js";
import { parseJsonValue } from "./json.js";

const serviceName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
const variable = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/u);
const strings = z.array(z.string());
const mount = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("bind"),
		source: z.string(),
		target: z.string(),
		read_only: z.literal(true),
		bind: z.strictObject({ create_host_path: z.literal(false) }),
	}),
	z.strictObject({
		type: z.literal("volume"),
		source: serviceName,
		target: z.string(),
		read_only: z.boolean().optional(),
	}),
]);
const service = z.strictObject({
	image: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]+$/u),
	pull_policy: z.literal("never"),
	restart: z.enum(["no", "unless-stopped", "on-failure"]).optional(),
	read_only: z.boolean().optional(),
	hostname: z.string().optional(),
	user: z.string().optional(),
	cap_drop: strings.optional(),
	security_opt: z.array(z.literal("no-new-privileges:true")).optional(),
	init: z.boolean().optional(),
	mem_limit: z.string().optional(),
	pids_limit: z.number().int().positive().optional(),
	cpus: z.number().positive().optional(),
	shm_size: z.string().optional(),
	command: strings.optional(),
	tmpfs: strings.optional(),
	environment: z.record(variable, z.string()).optional(),
	container_name: z
		.string()
		.regex(/^[a-z][a-z0-9_-]*-\$\{COMPOSE_PROJECT_NAME\}$/u)
		.optional(),
	networks: z.array(serviceName).optional(),
	network_mode: z.literal("none").optional(),
	volumes: z.array(mount).optional(),
	ports: z
		.array(z.string().regex(/^127\.0\.0\.1:[1-9][0-9]{0,4}:[1-9][0-9]{0,4}$/u))
		.length(1)
		.optional(),
	depends_on: z
		.record(
			serviceName,
			z.strictObject({ condition: z.literal("service_healthy") }),
		)
		.optional(),
	healthcheck: z.strictObject({
		test: strings.min(2),
		interval: z.string(),
		timeout: z.string(),
		retries: z.number().int().positive(),
		start_period: z.string().optional(),
	}),
});
const composeSchema = z.strictObject({
	services: z.record(serviceName, service),
	networks: z.record(
		serviceName,
		z.strictObject({ internal: z.literal(true).optional() }),
	),
	volumes: z.record(serviceName, z.strictObject({})),
});
const dependency = z.strictObject({
	runtime: z.literal("oci"),
	kind: z.literal("container"),
	image: z.string(),
	endpoints: z
		.strictObject({
			http: z.strictObject({
				port: z.number().int().positive().max(65535),
				external: z.literal(true),
			}),
		})
		.optional(),
});
export const socketPath = "/var/run/docker.sock";
export function fingerprint(value: string) {
	return createHash("sha256").update(value).digest("hex");
}
function requireMatch(condition: boolean): asserts condition {
	if (!condition)
		throw new Error(
			"The local container plan differs from the approved Bindle. Review its images, mounts, endpoints and dependencies before deploying.",
		);
}
async function verifyFile(path: string, expected: string | undefined) {
	requireMatch(
		expected !== undefined &&
			(await realpath(path)) === path &&
			(await lstat(path)).isFile(),
	);
	const hasher = createHash("sha256");
	for await (const chunk of createReadStream(path, {
		highWaterMark: 1024 * 1024,
	}))
		hasher.update(chunk);
	requireMatch(hasher.digest("hex") === expected);
}
function sameNames(a: string[], b: string[]) {
	return JSON.stringify(a.sort()) === JSON.stringify(b.sort());
}
export async function readContainerApproval(
	projectDir: string,
	hoboHome: string,
) {
	const project = await realpath(projectDir);
	const home = await realpath(hoboHome);
	const id = fingerprint(project);
	const dir = join(home, "local-containers");
	const file = join(dir, `${id}.json`);
	const distance = relative(project, home);
	requireMatch(distance === ".." || distance.startsWith("../"));
	for (const path of [dir, file]) {
		const info = await lstat(path);
		requireMatch(
			(info.mode & 0o077) === 0 &&
				info.uid === process.getuid?.() &&
				(path === dir ? info.isDirectory() : info.isFile()),
		);
	}
	const raw = await readFile(file, "utf8");
	const value = parseJsonValue(raw);
	const approval = parseLocalContainerApproval(value);
	const wire = fromJson(LocalContainerApprovalSchema, value);
	requireMatch(
		wire.projectDir === project &&
			isDeepStrictEqual(
				approval,
				toJson(LocalContainerApprovalSchema, wire, {
					alwaysEmitImplicit: true,
				}),
			),
	);
	const digest: `sha256:${string}` = `sha256:${fingerprint(raw)}`;
	return { approval, id, digest, projectName: `hobo-${id.slice(0, 20)}` };
}
type Compose = z.infer<typeof composeSchema>;

async function authorizeBindings(
	plan: Compose,
	approval: ParsedLocalContainerApproval,
	snapshot: string,
) {
	const usedFiles = new Set<string>();
	const usedAssets = new Set<string>();
	let usedSocket = false;
	for (const [name, spec] of Object.entries(plan.services)) {
		const nets = spec.networks ?? [];
		requireMatch(spec.network_mode ? !nets.length : nets.length > 0);
		for (const key of nets) {
			const network = plan.networks[key];
			requireMatch(
				Object.hasOwn(plan.networks, key) &&
					(network?.internal === true || spec.ports !== undefined),
			);
		}
		for (const binding of spec.volumes ?? []) {
			const src = binding.source;
			if (binding.type === "volume") {
				requireMatch(Object.hasOwn(plan.volumes, src));
			} else if (src === socketPath) {
				requireMatch(
					!usedSocket &&
						approval.socketService === name &&
						!spec.ports &&
						binding.target === socketPath &&
						spec.read_only === true &&
						spec.cap_drop?.includes("ALL") === true &&
						spec.security_opt?.includes("no-new-privileges:true") === true,
				);
				usedSocket = true;
			} else if (src.startsWith("./")) {
				const path = resolve(snapshot, src);
				requireMatch(
					`./${relative(snapshot, path)}` === src &&
						!src.startsWith("./../") &&
						!src.includes("$"),
				);
				await verifyFile(path, approval.files[src]);
				binding.source = path;
				usedFiles.add(src);
			} else {
				const assetName = src.slice(2, -1);
				const asset = approval.assets[assetName];
				requireMatch(
					asset !== undefined &&
						src === `\${${assetName}}` &&
						isAbsolute(asset.path) &&
						!asset.path.includes("$"),
				);
				await verifyFile(asset.path, asset.sha256);
				binding.source = asset.path;
				usedAssets.add(assetName);
			}
		}
	}
	requireMatch(
		usedSocket === (approval.socketService !== undefined) &&
			usedFiles.size === Object.keys(approval.files).length &&
			usedAssets.size === Object.keys(approval.assets).length,
	);
}
export function matchContainerGraph(
	definition: BindleDefinition,
	plan: Compose,
	images: ParsedLocalContainerApproval["images"],
) {
	const services = Object.keys(plan.services);
	requireMatch(
		sameNames(services, Object.keys(definition.resources)) &&
			sameNames(services, Object.keys(images)) &&
			!Object.keys(definition.connectors ?? {}).length,
	);
	let endpoint: { name: string; port: number } | undefined;
	for (const [name, spec] of Object.entries(plan.services)) {
		const resource = definition.resources[name];
		const annotation = resource?.annotations[0];
		requireMatch(
			resource?.kind === "container" &&
				resource.annotations.length === 1 &&
				resource.declaredAllow.length === 0 &&
				annotation?.provider === "hobo" &&
				annotation.option === "dependency",
		);
		const config = dependency.parse(annotation.config);
		const dependencies = definition.edges
			.filter((edge) => edge.from === name)
			.map((edge) => edge.to);
		requireMatch(
			config.image === spec.image &&
				(!spec.image.startsWith("sha256:") || spec.image === images[name]) &&
				sameNames(dependencies, Object.keys(spec.depends_on ?? {})),
		);
		if (config.endpoints) {
			const port = config.endpoints.http.port;
			requireMatch(
				!endpoint && spec.ports?.[0] === `127.0.0.1:${port}:${port}`,
			);
			endpoint = { name, port };
		} else requireMatch(spec.ports === undefined);
	}
	requireMatch(endpoint !== undefined);
	return endpoint;
}
export async function loadContainerPlan(
	projectDir: string,
	hoboHome: string,
	snapshot: string,
	definition: BindleDefinition,
) {
	const approval = await readContainerApproval(projectDir, hoboHome);
	const raw = await readFile(join(snapshot, "local.compose.json"), "utf8");
	requireMatch(fingerprint(raw) === approval.approval.composeSha256);
	const plan = composeSchema.parse(JSON.parse(raw));
	const endpoint = matchContainerGraph(
		definition,
		plan,
		approval.approval.images,
	);
	await authorizeBindings(plan, approval.approval, snapshot);
	const variables = new Set<string>();
	for (const spec of Object.values(plan.services)) {
		for (const value of Object.values(spec.environment ?? {})) {
			const remaining = value.replace(
				/\$\{([A-Z][A-Z0-9_]*)\}/gu,
				(_match, key: string) => {
					if (key !== "COMPOSE_PROJECT_NAME") {
						requireMatch(Object.hasOwn(approval.approval.secrets, key));
						variables.add(key);
					}
					return "";
				},
			);
			requireMatch(!remaining.includes("$"));
		}
	}
	requireMatch(
		variables.size === Object.keys(approval.approval.secrets).length,
	);
	return { ...approval, plan, endpoint };
}
export type LocalContainerPlan = Awaited<ReturnType<typeof loadContainerPlan>>;
