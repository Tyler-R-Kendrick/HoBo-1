import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "../json-inspect.js";
import {
	composeDocument,
	metadata,
	supportedServiceOptions,
	text,
	validHostAddress,
} from "./compose-validation.js";

export const COMPOSE_REVIEW_MAX_BYTES = 256 * 1024;

export interface ComposeService {
	readonly name: string;
	readonly role: "web" | "worker" | "database" | "unknown";
	readonly publishedPorts: readonly number[];
	readonly privatePorts: readonly number[];
	readonly persistentMounts: number;
	readonly dependsOn: readonly string[];
	readonly blockers: readonly string[];
}

export type ComposeReview =
	| { readonly ok: false; readonly error: string }
	| {
			readonly ok: true;
			readonly services: readonly ComposeService[];
			readonly blockers: readonly string[];
	  };

const serviceName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const reserved = new Set(["__proto__", "constructor", "prototype"]);
const serviceFields = new Set([
	"image",
	"ports",
	"expose",
	"volumes",
	"depends_on",
	"privileged",
	"network_mode",
	"pid",
	"ipc",
	"uts",
	"devices",
	"cap_add",
	"command",
	"entrypoint",
	"labels",
	"environment",
	"restart",
	"networks",
	"healthcheck",
	"container_name",
	"hostname",
	"working_dir",
	"user",
]);

function roleOf(name: string, service: JsonObject): ComposeService["role"] {
	const image = isJsonString(service.image)
		? service.image.split("/").at(-1)?.split(/[:@]/, 1)[0]
		: undefined;
	if (
		/^(postgres|mysql|mariadb|mongo|redis|valkey)$/.test(image ?? "") ||
		/^(db|database|postgres|mysql)$/.test(name)
	)
		return "database";
	if (/^(worker|jobs|queue|scheduler)([._-]|$)/.test(name)) return "worker";
	if (
		/^(web|api|frontend)([._-]|$)/.test(name) ||
		image === "nginx" ||
		image === "httpd"
	)
		return "web";
	return "unknown";
}

function portNumber(value: JsonValue | undefined): number | undefined {
	if (isJsonString(value) && /^[0-9]{1,5}$/.test(value))
		return portNumber(Number(value));
	return isJsonNumber(value) &&
		Number.isInteger(value) &&
		value > 0 &&
		value <= 65535
		? value
		: undefined;
}

function hasExtraFields(value: JsonObject, allowed: readonly string[]) {
	return Object.keys(value).some((key) => !allowed.includes(key));
}

function portTarget(value: JsonValue, published: boolean): number | undefined {
	if (isJsonObject(value)) {
		if (
			!published ||
			hasExtraFields(value, [
				"target",
				"published",
				"protocol",
				"mode",
				"host_ip",
				"name",
				"app_protocol",
			]) ||
			(value.host_ip !== undefined && !validHostAddress(value.host_ip)) ||
			(value.name !== undefined && !text(value.name)) ||
			(value.app_protocol !== undefined && !text(value.app_protocol)) ||
			(value.mode !== undefined &&
				value.mode !== "host" &&
				value.mode !== "ingress") ||
			(value.protocol !== undefined &&
				value.protocol !== "tcp" &&
				value.protocol !== "udp" &&
				value.protocol !== "sctp") ||
			(value.published !== undefined &&
				portNumber(value.published) === undefined)
		)
			return undefined;
		return portNumber(value.target);
	}
	if (!isJsonString(value)) return portNumber(value);
	const parts =
		/^(?:(?:(?:(?<ipv4>(?:\d{1,3}\.){3}\d{1,3})|\[(?<ipv6>[a-fA-F0-9:.]+)\]):)?(?<host>\d{1,5}):)?(?<target>\d{1,5})(?:\/(?:tcp|udp|sctp))?$/.exec(
			value,
		)?.groups;
	if (!parts || (!published && value.includes(":"))) return undefined;
	if (parts.host !== undefined && portNumber(parts.host) === undefined)
		return undefined;
	const address = parts.ipv4 ?? parts.ipv6;
	if (address !== undefined && !validHostAddress(address)) return undefined;
	return portNumber(parts.target);
}

function portsOf(
	value: JsonValue | undefined,
	published: boolean,
	blockers: Set<string>,
) {
	const ports = new Set<number>();
	if (value === undefined) return ports;
	if (!isJsonArray(value)) {
		blockers.add("Check the port list format.");
		return ports;
	}
	for (const entry of value) {
		const target = portTarget(entry, published);
		if (target === undefined) blockers.add("Review unsupported port mappings.");
		else ports.add(target);
	}
	return ports;
}

function persistentMounts(
	value: JsonValue | undefined,
	volumes: JsonObject,
	blockers: Set<string>,
) {
	if (value === undefined) return 0;
	if (!isJsonArray(value)) {
		blockers.add("Check the volume list format.");
		return 0;
	}
	let count = 0;
	for (const mount of value) {
		const parts = isJsonString(mount) ? mount.split(":") : [];
		const long = isJsonObject(mount) ? mount : undefined;
		const source = long ? long.source : parts.length > 1 ? parts[0] : undefined;
		const target = long ? long.target : parts.length > 1 ? parts[1] : parts[0];
		if (
			long?.type === "bind" ||
			(isJsonString(source) && /[\\/~]|^\./.test(source))
		) {
			blockers.add("Copy files from bind mounts separately.");
			continue;
		}
		if (
			!isJsonString(target) ||
			!target.startsWith("/") ||
			parts.length > 3 ||
			(parts[2] !== undefined && parts[2] !== "ro" && parts[2] !== "rw") ||
			(long &&
				hasExtraFields(long, [
					"type",
					"source",
					"target",
					"read_only",
					"volume",
					"tmpfs",
				])) ||
			(long &&
				long.read_only !== undefined &&
				!isJsonBoolean(long.read_only)) ||
			(long &&
				long.volume !== undefined &&
				(!isJsonObject(long.volume) || Object.keys(long.volume).length > 0)) ||
			(long && long.type !== "volume" && long.type !== "tmpfs") ||
			(long?.type === "tmpfs" &&
				(long.source !== undefined || long.volume !== undefined)) ||
			(long?.tmpfs !== undefined &&
				(long.type !== "tmpfs" ||
					!isJsonObject(long.tmpfs) ||
					Object.keys(long.tmpfs).length > 0))
		) {
			blockers.add("Review unsupported storage mounts.");
			continue;
		}
		if (long?.type === "tmpfs") continue;
		if (
			source !== undefined &&
			(!isJsonString(source) || !Object.hasOwn(volumes, source))
		)
			blockers.add("Identify the source of each undeclared volume.");
		count++;
	}
	return count;
}

function dependenciesOf(
	value: JsonValue | undefined,
	names: Set<string>,
	blockers: Set<string>,
) {
	if (value === undefined) return [];
	const dependencies = new Set<string>();
	const refs = isJsonObject(value) ? Object.keys(value) : value;
	if (!isJsonArray(refs)) {
		blockers.add("Check the dependency list format.");
		return [];
	}
	for (const name of refs) {
		if (!isJsonString(name) || !names.has(name)) {
			blockers.add("Resolve missing service dependencies.");
			continue;
		}
		dependencies.add(name);
		if (!isJsonObject(value)) continue;
		const settings = value[name];
		if (
			!isJsonObject(settings) ||
			hasExtraFields(settings, ["condition", "required", "restart"]) ||
			(settings.required !== undefined && !isJsonBoolean(settings.required)) ||
			(settings.restart !== undefined && !isJsonBoolean(settings.restart)) ||
			(settings.condition !== "service_started" &&
				settings.condition !== "service_healthy" &&
				settings.condition !== "service_completed_successfully")
		)
			blockers.add("Review unsupported dependency conditions.");
	}
	return [...dependencies].sort();
}

function hasDependencyCycle(services: readonly ComposeService[]) {
	const edges = new Map(
		services.map((service) => [service.name, service.dependsOn]),
	);
	const visiting = new Set<string>();
	function visit(name: string): boolean {
		if (visiting.has(name)) return true;
		const links = edges.get(name);
		if (!links) return false;
		visiting.add(name);
		if (links.some(visit)) return true;
		visiting.delete(name);
		edges.delete(name);
		return false;
	}
	return services.some((service) => visit(service.name));
}

function plainDeclarations(value: JsonValue | undefined) {
	if (value === undefined) return true;
	return (
		isJsonObject(value) &&
		Object.entries(value).every(
			([name, options]) =>
				!reserved.has(name) &&
				(options === null ||
					(isJsonObject(options) &&
						!hasExtraFields(options, ["name", "labels"]) &&
						metadata(options.labels) &&
						(options.name === undefined || text(options.name)))),
		)
	);
}

function simpleNetworks(value: JsonValue | undefined, networks: JsonObject) {
	if (value === undefined) return true;
	const known = (key: JsonValue) =>
		isJsonString(key) && (key === "default" || Object.hasOwn(networks, key));
	if (isJsonArray(value)) return value.every(known);
	return (
		isJsonObject(value) &&
		Object.entries(value).every(
			([key, settings]) =>
				known(key) &&
				(settings === null ||
					(isJsonObject(settings) && Object.keys(settings).length === 0)),
		)
	);
}

function inspectService(
	name: string,
	value: JsonValue,
	names: Set<string>,
	volumes: JsonObject,
	networks: JsonObject,
): ComposeService {
	const blockers = new Set<string>();
	const service = isJsonObject(value) ? value : {};
	if (!isJsonString(service.image) || !service.image.trim())
		blockers.add("Identify the service image before moving.");
	if (
		!supportedServiceOptions(service) ||
		Object.keys(service).some((key) => !serviceFields.has(key))
	)
		blockers.add("Review unsupported service settings.");
	if (service.privileged !== undefined && service.privileged !== false)
		blockers.add("Remove privileged mode or arrange an isolated host.");
	if (
		["network_mode", "pid", "ipc", "uts", "devices", "cap_add"].some((key) =>
			Object.hasOwn(service, key),
		)
	)
		blockers.add("Review host access and isolation requirements.");
	if (!simpleNetworks(service.networks, networks))
		blockers.add("Review network attachments and isolation.");
	const published = portsOf(service.ports, true, blockers);
	const privatePorts = portsOf(service.expose, false, blockers);
	for (const port of published) privatePorts.delete(port);
	return {
		name,
		role: roleOf(name, service),
		publishedPorts: [...published].sort((a, b) => a - b),
		privatePorts: [...privatePorts].sort((a, b) => a - b),
		persistentMounts: persistentMounts(service.volumes, volumes, blockers),
		dependsOn: dependenciesOf(service.depends_on, names, blockers),
		blockers: [...blockers].sort(),
	};
}

export function reviewComposeJson(input: string): ComposeReview {
	if (
		input.length > COMPOSE_REVIEW_MAX_BYTES ||
		new TextEncoder().encode(input).length > COMPOSE_REVIEW_MAX_BYTES
	)
		return {
			ok: false,
			error: "Choose a Compose JSON export no larger than 256 KiB.",
		};
	let project: JsonValue;
	try {
		const parsed = composeDocument(input);
		if (parsed.error) return { ok: false, error: parsed.error };
		project = parsed.project;
	} catch {
		return { ok: false, error: "Choose a valid Compose JSON export." };
	}
	if (!isJsonObject(project) || !isJsonObject(project.services))
		return {
			ok: false,
			error: "Choose a Compose project with a services object.",
		};
	const entries = Object.entries(project.services);
	if (entries.length < 1 || entries.length > 64)
		return { ok: false, error: "Review between 1 and 64 services at a time." };
	const names = new Set(entries.map(([name]) => name));
	if ([...names].some((name) => !serviceName.test(name) || reserved.has(name)))
		return { ok: false, error: "Review service names before importing." };
	const blockers = [];
	if (
		(project.name !== undefined && !text(project.name)) ||
		(project.version !== undefined && !text(project.version)) ||
		Object.keys(project).some(
			(key) =>
				!["name", "version", "volumes", "networks", "services"].includes(key),
		)
	)
		blockers.push("Review unsupported project settings.");
	if (!plainDeclarations(project.volumes))
		blockers.push("Check the project volume declarations.");
	if (!plainDeclarations(project.networks))
		blockers.push("Review network drivers, external networks and host access.");
	const networks = isJsonObject(project.networks) ? project.networks : {};
	const volumes = isJsonObject(project.volumes) ? project.volumes : {};
	const services = entries
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, value]) =>
			inspectService(name, value, names, volumes, networks),
		);
	if (hasDependencyCycle(services))
		blockers.push("Resolve circular dependencies between services.");
	return { ok: true, services, blockers };
}
