import { createHash } from "node:crypto";
import { MANIFEST_SCHEMA, parseManifest } from "@hobo/bindles";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import { hashDeploymentPlan, parseDeploymentPlan } from "@hobo/manifest-plan";
import {
	checkDependency,
	checkDurableMount,
	checkImage,
	checkLocator,
	checkPort,
	checkPublicPort,
	checkReleaseCoordinates,
	checkReleaseName,
	checkServiceRole,
} from "../_generated/cue/release/parse.js";
import type {
	ReleaseCoordinates,
	ServiceRole,
} from "../_generated/cue/release/types.js";
import { desiredSpecHash } from "../orchestrator/desired-state.js";
import { type PlanConfig, plan } from "../planner/plan.js";
import type { PlannerRegistry } from "../registry/catalog.js";

function refuse(path: string, action: string): never {
	throw new TypeError(`${path}: ${action}`);
}

function inspect<T>(path: string, read: () => T) {
	try {
		return read();
	} catch {
		return refuse(path, "refresh the placement and approval evidence");
	}
}

function fields(input: JsonValue, path: string, allowed?: string[]) {
	if (!isJsonObject(input)) return refuse(path, "provide an object");
	for (const key of Object.keys(input)) {
		if (
			!checkReleaseName(key).ok ||
			Object.hasOwn(Object.prototype, key) ||
			key.startsWith("store_")
		)
			refuse(path, "rename an invalid or reserved field");
		if (allowed && !allowed.includes(key))
			refuse(`${path}.${key}`, "unsupported field; remove it before planning");
	}
	return input;
}
function list(input: JsonValue | undefined, path: string) {
	if (input === undefined) return [];
	if (!isJsonArray(input)) return refuse(path, "provide a list");
	return input;
}
function port(value: JsonValue, path: string) {
	if (isJsonString(value)) {
		const match = /^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(?:\/tcp)?$/.exec(value);
		if (match) value = { target: Number(match[2]), published: match[1] };
	}
	const parsed = checkPublicPort(value);
	if (!parsed.ok || !checkPort(Number(parsed.value.published)).ok)
		return refuse(path, "specify a TCP host and container port");
	return {
		published: Number(parsed.value.published),
		target: parsed.value.target,
	};
}
function mount(value: JsonValue, path: string) {
	if (isJsonString(value)) {
		const parts = value.split(":");
		if (parts.length === 2)
			value = { type: "volume", source: parts[0], target: parts[1] };
	}
	const parsed = checkDurableMount(value);
	if (!parsed.ok)
		return refuse(path, "use a named volume at an absolute container path");
	return parsed.value;
}
function dependencies(
	input: JsonValue | undefined,
	services: JsonObject,
	path: string,
) {
	const conditions = new Map<string, string>();
	const entries = Array.isArray(input)
		? input.map((v): [JsonValue, JsonValue] => [
				v,
				{ condition: "service_started" },
			])
		: Object.entries(fields(input === undefined ? {} : input, path));
	for (const [key, rule] of entries) {
		const parsed = checkDependency(rule);
		if (
			!isJsonString(key) ||
			!Object.hasOwn(services, key) ||
			conditions.has(key) ||
			!parsed.ok
		)
			refuse(
				path,
				"use distinct existing services with started or healthy conditions",
			);
		conditions.set(key, parsed.value.condition);
	}
	return [...conditions.entries()]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([name, condition]) => ({ name, condition }));
}
function locators(
	input: JsonValue | undefined,
	declared: JsonObject,
	path: string,
) {
	const names = new Set<string>();
	for (const value of list(input, path)) {
		const ref = checkLocator(value);
		if (!ref.ok || !Object.hasOwn(declared, ref.value) || names.has(ref.value))
			refuse(path, "reference distinct external owner-store names");
		names.add(ref.value);
	}
	return [...names].sort().map((name) => `owner://${name}`);
}

export interface ComposeAuthority {
	readonly scope: ReleaseCoordinates;
	readonly placement: Omit<PlanConfig, "deploymentId">;
	readonly registry: PlannerRegistry;
	roleFor(name: string, image: string): ServiceRole | undefined;
	acceptsVolume(
		id: string,
		provider: string,
		region: string | undefined,
	): boolean;
}
export function planCompose(text: string, authority: ComposeAuthority) {
	const scope = checkReleaseCoordinates(authority.scope);
	if (!scope.ok) refuse("scope", "supply tenant, project and environment");
	const { tenant, project, environment } = scope.value;
	const deploymentId = [tenant, project, environment].join(":");
	if (
		!isJsonString(text) ||
		text.length > 262144 ||
		Buffer.byteLength(text) > 262144
	)
		refuse("compose", "limit the export to 256 KiB");
	const source = fields(parseJsonValue(text), "compose", [
		"services",
		"name",
		"volumes",
		"secrets",
	]);
	if (Object.hasOwn(source, "name") && source.name !== project)
		refuse("name", "confirm the project name");
	const services = fields(source.services, "services");
	const names = Object.keys(services).sort();
	if (!names.length || names.length > 64)
		refuse("services", "provide 1 to 64 services");
	const volumes = fields(
		source.volumes === undefined ? {} : source.volumes,
		"volumes",
	);
	const secrets = source.secrets === undefined ? {} : source.secrets;
	if (!isJsonObject(secrets)) refuse("secrets", "declare external names only");
	for (const [key, ref] of Object.entries(secrets)) {
		if (
			!checkLocator(key).ok ||
			!isJsonObject(ref) ||
			ref.external !== true ||
			Object.keys(ref).length !== 1
		)
			refuse("secrets", "use external owner-store names only");
	}
	const manifest: Record<string, JsonObject> = {};
	const details = new Map<string, JsonObject>();
	const used = new Set<string>();
	const publications = new Set<number>();
	for (const name of names) {
		const path = `services.${name}`;
		const service = fields(services[name], path, [
			"image",
			"depends_on",
			"ports",
			"volumes",
			"secrets",
		]);
		const image = checkImage(service.image);
		if (!image.ok) refuse(path + ".image", "use an immutable image digest");
		const role = checkServiceRole(
			inspect(path + ".image", () => authority.roleFor(name, image.value)),
		);
		if (!role.ok)
			refuse(path + ".image", "review this image and confirm its role");
		const ports = list(service.ports, path + ".ports");
		if ((role.value === "web" ? 1 : 0) !== ports.length)
			refuse(
				path + ".ports",
				"only web services may publish a single TCP route",
			);
		const route = ports.length ? port(ports[0], path + ".ports") : undefined;
		if (route) {
			if (publications.has(route.published))
				refuse(path + ".ports", "resolve overlapping published ports");
			publications.add(route.published);
		}
		const deps = dependencies(
			service.depends_on,
			services,
			path + ".depends_on",
		);
		const bind = deps.map((d) => d.name);
		const mounts = list(service.volumes, path + ".volumes");
		if (role.value === "database" && !mounts.length)
			refuse(path + ".volumes", "attach durable storage");
		const targets = new Set<string>();
		const storage = mounts
			.map((v) => {
				const m = mount(v, path + ".volumes");
				const declaration = volumes[m.source];
				if (
					!Object.hasOwn(volumes, m.source) ||
					(declaration !== null &&
						(!isJsonObject(declaration) || Object.keys(declaration).length)) ||
					used.has(m.source) ||
					targets.has(m.target)
				)
					refuse(
						path + ".volumes",
						"declare a unique named volume and target for each exclusive mount",
					);
				targets.add(m.target);
				used.add(m.source);
				const key = "store_" + m.source;
				bind.push(key);
				manifest[key] = { type: "data.v1", port: "hobo:volume" };
				details.set(key, {
					volumeId:
						"volume:" +
						createHash("sha256")
							.update(`${deploymentId}:${m.source}`)
							.digest("hex"),
					retain: true,
				});
				return { volume: key, target: m.target };
			})
			.sort((a, b) => (a.volume < b.volume ? -1 : 1));
		manifest[name] = {
			type: "data.v1",
			port: "hobo:" + role.value,
			bind: bind.sort(),
		};
		details.set(name, {
			role: role.value,
			image: image.value,
			storage,
			dependencies: deps,
			locators: locators(service.secrets, secrets, path + ".secrets"),
			...(route ? { route } : undefined),
		});
	}
	if (used.size !== Object.keys(volumes).length)
		refuse("volumes", "remove unused declarations");
	const bindle = parseManifest({
		schema: MANIFEST_SCHEMA,
		componentHost: { kind: "oci", version: "1" },
		resources: manifest,
	});
	const result = inspect("placement", () =>
		plan(bindle, { ...authority.placement, deploymentId }, authority.registry),
	);
	if (!result.ok) refuse("services.depends_on", result.reason);
	const resources = result.plan.resources.map((resource) => {
		const spec = details.get(resource.name);
		if (!spec || Object.hasOwn(resource.realizationParameters ?? {}, "release"))
			refuse("placement", "cannot represent selected offering");
		const { volumeId } = spec;
		if (
			isJsonString(volumeId) &&
			inspect("volumes." + resource.name.slice(6), () =>
				authority.acceptsVolume(volumeId, resource.provider, resource.region),
			) !== true
		)
			refuse(
				"volumes." + resource.name.slice(6),
				"confirm durable storage in the selected region",
			);
		return {
			...resource,
			deploymentId,
			realizationParameters: {
				...resource.realizationParameters,
				release: spec,
			},
		};
	});
	const resolved = parseDeploymentPlan({ ...result.plan, resources });
	return {
		deploymentId,
		bindle,
		plan: resolved,
		planHash: hashDeploymentPlan(resolved),
		decisions: result.decisions,
		hostingCommitment: result.hostingCommitment,
	};
}
export type ComposePlan = ReturnType<typeof planCompose>;
export function changedComposeResources(
	before: ComposePlan,
	after: ComposePlan,
) {
	if (before.deploymentId !== after.deploymentId)
		refuse("scope", "compare plans for one deployment");
	const hashes = (review: ComposePlan) =>
		new Map(
			review.plan.resources.map((r) => [
				r.name,
				desiredSpecHash({
					...r,
					deps: [...r.deps],
					nonPortableRows: r.nonPortableRows?.slice(),
				}),
			]),
		);
	const left = hashes(before),
		right = hashes(after);
	return [...new Set([...left.keys(), ...right.keys()])]
		.sort()
		.filter((key) => left.get(key) !== right.get(key));
}
