import { lstat, readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BindleDefinition } from "@hobo/bindles";
import { isProviderYard } from "@hobo/yards";
import { isYard } from "@hobo/yards/catalog";
import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonTree,
} from "../json-inspect.js";
import type {
	ExampleBindleContainer,
	ExampleBindleWebApp,
	ExampleCatalogEntry,
	ExamplePolicy,
	ExampleRuntimeDescriptor,
	ExampleRuntimeResource,
	ExampleRuntimeRoute,
	ExampleTopology,
	ExampleUiKind,
	ExampleYard,
	RuntimeAction,
} from "./catalog-contract.js";
import { deriveWebGuestFromBindle } from "./derive-web-guest.js";
import type {
	MutableSparseBudgetPolicy,
	RoutingPolicy,
} from "./policy-planner.js";
import { synthesizeTryRuntimeFromDeclared } from "./synthesize-try-runtime.js";
import {
	examplesWorkspaceRoot,
	loadYardDeploySources,
	yardDeployByTarget,
} from "./yard-deploy-source.js";

export type {
	ExampleCatalogEntry,
	ExamplePolicy,
	ExampleRuntimeDescriptor,
	ExampleTopology,
	ExampleUiKind,
	ExampleYard,
	RuntimeAction,
} from "./catalog-contract.js";

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

type ExampleAppModule = {
	readonly default?: BindleDefinition;
	readonly runtime?: JsonValue;
};

type NodeErrno = {
	readonly code?: string;
};

type MutableRuntimeRoute = {
	method: ExampleRuntimeRoute["method"];
	path: string;
	action: RuntimeAction;
	resource?: string;
	key?: string;
};

type ParsedMeta = {
	readonly id: string;
	readonly title: string;
	readonly blurb: string;
	readonly tags: readonly string[];
	readonly needs: readonly string[];
	readonly ui: ExampleUiKind;
	readonly deployKind: "browser-wit" | "local-bridge";
	readonly entry: string;
	readonly sourcePath: string;
};

type ParsedDescriptor = {
	readonly appPolicy: ExamplePolicy;
	readonly deploymentPolicy: ExamplePolicy;
	readonly topology: ExampleTopology;
};

type ParsedYardPool = {
	readonly homeStationId: string;
	readonly yards: readonly ExampleYard[];
	readonly yardIds: Set<string>;
};

type ExampleRuntimeParts = {
	readonly runtime: ExampleRuntimeDescriptor;
	readonly guestHandlersSource: string;
};

const appModuleCache = new Map<string, Promise<ExampleAppModule>>();

const UNLOADABLE_BY_HOST = new Set([
	"ERR_MODULE_NOT_FOUND",
	"ERR_UNKNOWN_FILE_EXTENSION",
	"ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
]);

const nodeRequire = createRequire(import.meta.url);

async function importTypeScript<T>(url: string): Promise<T> {
	try {
		return (await import(url)) as T;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		const unloadable =
			error instanceof SyntaxError ||
			(code !== undefined && UNLOADABLE_BY_HOST.has(code));
		if (!unloadable) throw error;
		nodeRequire(
			path.join(examplesWorkspaceRoot(), "scripts/lib/ts-loader.mts"),
		);
		return nodeRequire(fileURLToPath(url)) as T;
	}
}

function importAppModule(appPath: string): Promise<ExampleAppModule> {
	const cached = appModuleCache.get(appPath);
	if (cached) return cached;
	const loaded: Promise<ExampleAppModule> = importTypeScript(
		pathToFileURL(appPath).href,
	);
	appModuleCache.set(appPath, loaded);
	return loaded;
}

const CATALOG_CACHE: unique symbol = Symbol.for("hobo.site.examplesCatalog");
const sharedScope: typeof globalThis & {
	[CATALOG_CACHE]?: Map<string, Promise<readonly ExampleCatalogEntry[]>>;
} = globalThis;
const catalogCache: Map<
	string,
	Promise<readonly ExampleCatalogEntry[]>
> = sharedScope[CATALOG_CACHE] ?? new Map();
sharedScope[CATALOG_CACHE] = catalogCache;

type Surface = "console" | "directory";

export function loadExamplesCatalog(
	repoRoot = examplesWorkspaceRoot(),
	surface: Surface = "console",
): Promise<readonly ExampleCatalogEntry[]> {
	const key = `${surface}:${repoRoot}`;
	const cached = catalogCache.get(key);
	if (cached) return cached;
	const loaded = loadExamplesCatalogUncached(repoRoot, surface);
	catalogCache.set(key, loaded);
	return loaded;
}

async function* exampleDefinitions(trySiteRoot: string, surface: Surface) {
	const examplesRoot = path.join(trySiteRoot, "apps");
	const directories = (await readdir(examplesRoot, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
	for (const directory of directories) {
		const exampleRoot = path.join(examplesRoot, directory);
		let metaText: string;
		try {
			metaText = await readFile(path.join(exampleRoot, "meta.json"), "utf8");
		} catch (error) {
			if (error instanceof Error && isMissingFile(error)) continue;
			throw error;
		}
		const metadata = record(parseJsonTree(metaText), "meta.json");
		if (!publicMetadata(metadata, surface)) continue;
		const directoryOnly = metadata.visibility === "directory";
		const meta = parseMeta(metadata, directory);
		const descriptor = readDescriptor(
			parseJsonTree(
				await readFile(path.join(exampleRoot, "yard.json"), "utf8"),
			),
			directory,
		);
		yield { exampleRoot, meta, descriptor, directoryOnly };
	}
}

export async function validateExampleDefinitions(
	repoRoot = examplesWorkspaceRoot(),
) {
	const ids: string[] = [];
	for await (const { exampleRoot, meta } of exampleDefinitions(
		path.join(repoRoot, "examples", "try-site"),
		"directory",
	)) {
		const file = await lstat(path.join(exampleRoot, meta.entry)).catch(
			() => undefined,
		);
		if (!file?.isFile()) {
			throw new TypeError(`meta.entry for ${meta.id} must name a regular file`);
		}
		ids.push(meta.id);
	}
	return ids;
}

async function loadExamplesCatalogUncached(
	repoRoot: string,
	surface: Surface,
): Promise<readonly ExampleCatalogEntry[]> {
	const trySiteRoot = path.join(repoRoot, "examples", "try-site");
	const pool = await parseYardPool(
		repoRoot,
		parseJsonTree(await readFile(path.join(trySiteRoot, "yards.json"), "utf8")),
	);
	const catalog: ExampleCatalogEntry[] = [];

	for await (const {
		exampleRoot,
		meta,
		descriptor: data,
		directoryOnly,
	} of exampleDefinitions(trySiteRoot, surface)) {
		const descriptor = parseDescriptor(data, pool);
		const members = descriptor.topology.junction.yardIds;
		if (
			directoryOnly &&
			(meta.deployKind !== "browser-wit" ||
				members.length !== 1 ||
				members[0] !== "yard:browser-wasm")
		) {
			throw new TypeError(
				`Directory trial ${meta.id} must use only the browser Yard`,
			);
		}
		const appPath = path.join(exampleRoot, meta.entry);
		const appSource = await readFile(appPath, "utf8");
		let handlersFile = "";
		try {
			handlersFile = await readFile(
				path.join(exampleRoot, "handlers.txt"),
				"utf8",
			);
		} catch (error) {
			if (!(error instanceof Error && isMissingFile(error))) throw error;
		}
		const appModule = await importAppModule(appPath);

		const { runtime, guestHandlersSource } = resolveExampleRuntime(
			meta.id,
			meta.deployKind,
			appSource,
			appModule,
			handlersFile,
		);
		const bindleContainers = extractBindleContainers(appModule.default);
		const bindleWebApp = extractBindleWebApp(appModule.default);
		if (
			meta.deployKind === "local-bridge" &&
			bindleContainers.length === 0 &&
			bindleWebApp === null
		) {
			throw new TypeError(
				`${meta.id}: local-bridge Bindle must declare b.web(waspApp|convexApp(...)) and/or b.container({ image }) resources to ship`,
			);
		}

		catalog.push({
			...meta,
			source: `${appSource.trimEnd()}\n`,
			handlersSource: guestHandlersSource,
			bindleContainers,
			bindleWebApp,
			runtime,
			...descriptor,
		});
	}

	return catalog;
}

const BRIDGE_PLACEHOLDER_RUNTIME: ExampleRuntimeDescriptor = {
	schemaVersion: "hobo.try-runtime/v1",
	resources: {},
	routes: [{ method: "GET", path: "/health", action: "health" }],
};

function extractBindleWebApp(
	definition: BindleDefinition | undefined,
): ExampleBindleWebApp | null {
	if (!definition) return null;
	for (const resource of Object.values(definition.resources)) {
		if (resource.kind !== "web") continue;
		for (const annotation of resource.annotations) {
			if (annotation.option !== "webapp" || annotation.provider !== "hobo") {
				continue;
			}
			const config = annotation.config as JsonObject;
			const framework = config.framework;
			const root = config.root;
			if (isJsonString(framework) && isJsonString(root)) {
				return { framework, root };
			}
		}
	}
	return null;
}

function extractBindleContainers(
	definition: BindleDefinition | undefined,
): readonly ExampleBindleContainer[] {
	if (!definition) return [];
	const out: ExampleBindleContainer[] = [];
	for (const [name, resource] of Object.entries(definition.resources)) {
		if (resource.kind !== "container") continue;
		for (const annotation of resource.annotations) {
			if (
				annotation.option !== "dependency" ||
				annotation.provider !== "hobo"
			) {
				continue;
			}
			const config = annotation.config as JsonObject;
			const image = config.image;
			if (isJsonString(image) && image.length > 0) {
				out.push({ name, image });
			}
		}
	}
	return out;
}

function resolveExampleRuntime(
	id: string,
	deployKind: "browser-wit" | "local-bridge",
	appSource: string,
	appModule: ExampleAppModule,
	handlersFile: string,
): ExampleRuntimeParts {
	if (deployKind === "local-bridge") {
		return { runtime: BRIDGE_PLACEHOLDER_RUNTIME, guestHandlersSource: "" };
	}

	const bindleDef = appModule.default;
	const webFactory = bindleDef?.entrypoint("web");
	const webFactoryTag = Object.prototype.toString.call(webFactory);
	const hasWebEntrypoint =
		webFactoryTag === "[object Function]" ||
		webFactoryTag === "[object AsyncFunction]";

	if (hasWebEntrypoint && bindleDef && appModule.runtime === undefined) {
		return deriveWebGuestFromBindle(bindleDef, appSource);
	}

	if (appModule.runtime !== undefined) {
		return {
			runtime: parseRuntime(appModule.runtime),
			guestHandlersSource: handlersFile.trim(),
		};
	}

	if (handlersFile.trim().length > 0) {
		return {
			runtime: synthesizeTryRuntimeFromDeclared(appSource),
			guestHandlersSource: handlersFile.trim(),
		};
	}

	throw new TypeError(
		`Example ${id}: export runtime, handlers.txt, or bindle default with b.web(Trainable)`,
	);
}

export function publicMetadata(meta: JsonObject, surface: Surface = "console") {
	return (
		(meta.visibility === undefined ||
			meta.visibility === "public" ||
			(surface === "directory" && meta.visibility === "directory")) &&
		(meta.retired === undefined || meta.retired === false)
	);
}

function parseMeta(value: JsonValue, directory: string): ParsedMeta {
	const input = record(value, `${directory}/meta.json`);
	for (const field of ["verified", "evidence", "check"]) {
		if (Object.hasOwn(input, field)) {
			throw new TypeError(`meta.${field} belongs in reviewed evidence`);
		}
	}
	const id = string(input.id, "meta.id");
	if (!ID.test(id) || id !== directory) {
		throw new TypeError(
			`meta.id must match its example directory (${directory})`,
		);
	}
	const entry = string(input.entry, "meta.entry");
	if (!/^[a-z0-9-]+\.(?:ts|mts)$/u.test(entry)) {
		throw new TypeError("meta.entry must be a local TypeScript filename");
	}
	const sourcePath = string(input.sourcePath, "meta.sourcePath");
	if (sourcePath !== `examples/try-site/apps/${id}/${entry}`) {
		throw new TypeError(
			`meta.sourcePath must be examples/try-site/apps/${id}/${entry}`,
		);
	}
	const ui = parseUiKind(string(input.ui, "meta.ui"));
	const deployKindRaw =
		input.deployKind === undefined
			? "browser-wit"
			: string(input.deployKind, "meta.deployKind");
	if (deployKindRaw !== "browser-wit" && deployKindRaw !== "local-bridge") {
		throw new TypeError("meta.deployKind must be browser-wit or local-bridge");
	}
	return {
		id,
		title: string(input.title, "meta.title"),
		blurb: string(input.blurb, "meta.blurb"),
		tags: strings(input.tags, "meta.tags"),
		needs: strings(input.needs, "meta.needs"),
		ui,
		deployKind: deployKindRaw,
		entry,
		sourcePath,
	};
}

function readDescriptor(value: JsonValue, directory: string) {
	const input = record(value, `${directory}/yard.json`);
	if (input.schemaVersion !== "hobo.try-example/v1") {
		throw new TypeError("yard.schemaVersion must be hobo.try-example/v1");
	}
	record(input.topology, "yard.topology");
	return input;
}

function parseDescriptor(
	input: JsonObject,
	pool: ParsedYardPool,
): ParsedDescriptor {
	return {
		appPolicy: parsePolicy(input.appPolicy, "appPolicy"),
		deploymentPolicy: parsePolicy(input.deploymentPolicy, "deploymentPolicy"),
		topology: parseTopology(input.topology, pool),
	};
}

async function parseYardPool(
	repoRoot: string,
	value: JsonValue,
): Promise<ParsedYardPool> {
	const input = record(value, "yards.json");
	if (input.schemaVersion !== "hobo.try-yards/v1") {
		throw new TypeError("yards.schemaVersion must be hobo.try-yards/v1");
	}
	const homeStation = record(input.homeStation, "yards.homeStation");
	if (!isJsonArray(input.yards) || input.yards.length === 0) {
		throw new TypeError("yards.yards must contain provider-specific Yards");
	}
	const sources = yardDeployByTarget(await loadYardDeploySources(repoRoot));
	const yards = await Promise.all(
		input.yards.map(async (entry, index): Promise<ExampleYard> => {
			const registration = record(entry, `yards.yards[${index}]`);
			const targetId = string(
				registration.targetId,
				`yards.yards[${index}].targetId`,
			);
			const source = sources.get(targetId);
			if (!source) throw new Error(`No Yard module registered for ${targetId}`);
			const url = pathToFileURL(path.join(repoRoot, source.sourcePath)).href;
			const { default: yard } = await importTypeScript<{ default: unknown }>(
				url,
			);
			if (!isYard(yard))
				throw new TypeError(`${source.sourcePath} must export a Yard`);
			const row = {
				id: string(registration.id, `yards.yards[${index}].id`),
				targetId,
				providerId: yard.providerId,
				campId: string(registration.campId, `yards.yards[${index}].campId`),
			};
			return isProviderYard(yard)
				? { ...row, moduleSpecifier: source.moduleSpecifier }
				: row;
		}),
	);
	const ids = new Set(yards.map((yard) => yard.id));
	if (ids.size !== yards.length) throw new TypeError("Yard IDs must be unique");
	return {
		homeStationId: string(homeStation.id, "yards.homeStation.id"),
		yards,
		yardIds: ids,
	};
}

function parsePolicy(
	value: JsonValue | undefined,
	label: string,
): ExamplePolicy {
	const input = record(value, label);
	const output: MutableSparseBudgetPolicy = {};
	const known = new Set([
		"preferLocal",
		"routing",
		"redundancy",
		"maxReplicas",
		"maxConcurrent",
		"monthlySpendCapUsd",
		"resourcePool",
	]);
	for (const key of Object.keys(input)) {
		if (!known.has(key)) {
			throw new TypeError(`${label}.${key} is not a policy field`);
		}
	}
	if (input.preferLocal !== undefined) {
		output.preferLocal = boolean(input.preferLocal, `${label}.preferLocal`);
	}
	if (input.routing !== undefined) {
		output.routing = oneOf(input.routing, `${label}.routing`, [
			"local-first",
			"latency-first",
			"cost-first",
		] as const) satisfies RoutingPolicy;
	}
	if (input.redundancy !== undefined) {
		output.redundancy = oneOf(input.redundancy, `${label}.redundancy`, [
			"none",
			"active-passive",
			"active-active",
			"mirror",
		] as const);
	}
	if (input.maxReplicas !== undefined) {
		output.maxReplicas = integer(input.maxReplicas, `${label}.maxReplicas`, 0);
	}
	if (input.maxConcurrent !== undefined) {
		output.maxConcurrent = integer(
			input.maxConcurrent,
			`${label}.maxConcurrent`,
			1,
		);
	}
	if (input.monthlySpendCapUsd !== undefined) {
		output.monthlySpendCapUsd = finiteNumber(
			input.monthlySpendCapUsd,
			`${label}.monthlySpendCapUsd`,
			0,
		);
	}
	if (input.resourcePool !== undefined) {
		output.resourcePool = strings(
			input.resourcePool,
			`${label}.resourcePool`,
		).map((entry) =>
			oneOf(entry, `${label}.resourcePool`, [
				"local",
				"anonymous-remote",
				"paid-remote",
			] as const),
		);
	}
	return output;
}

function parseTopology(
	value: JsonValue | undefined,
	pool: ParsedYardPool,
): ExampleTopology {
	const input = record(value, "topology");
	const junction = record(input.junction, "topology.junction");
	const junctionYardIds = references(
		junction.yardIds,
		"topology.junction.yardIds",
		pool.yardIds,
	);
	const allowedYardIds =
		input.allowedYardIds === null || input.allowedYardIds === undefined
			? null
			: references(
					input.allowedYardIds,
					"topology.allowedYardIds",
					pool.yardIds,
				);
	const junctionMembers = new Set(junctionYardIds);
	if (allowedYardIds?.some((id) => !junctionMembers.has(id))) {
		throw new TypeError(
			"topology.allowedYardIds must be a subset of topology.junction.yardIds",
		);
	}
	return {
		homeStation: {
			id: pool.homeStationId,
			registeredYardIds: [...pool.yardIds],
		},
		yards: pool.yards,
		junction: {
			id: string(junction.id, "topology.junction.id"),
			yardIds: junctionYardIds,
		},
		allowedYardIds,
	};
}

function parseRuntime(value: JsonValue): ExampleRuntimeDescriptor {
	const input = record(value, "runtime.json");
	if (input.schemaVersion !== "hobo.try-runtime/v1") {
		throw new TypeError("runtime.schemaVersion must be hobo.try-runtime/v1");
	}
	const resourcesInput = record(input.resources, "runtime.resources");
	const resources: Record<string, ExampleRuntimeResource> = {};
	for (const [name, raw] of Object.entries(resourcesInput)) {
		const resource = record(raw, `runtime.resources.${name}`);
		if (resource.kind !== "kv" && resource.kind !== "queue") {
			throw new TypeError(`runtime resource ${name} has an invalid kind`);
		}
		resources[name] = {
			kind: resource.kind,
			initial: resource.initial ?? null,
		};
	}
	if (!isJsonArray(input.routes) || input.routes.length === 0) {
		throw new TypeError("runtime.routes must be a non-empty array");
	}
	const routes = input.routes.map((raw, index) => {
		const route = record(raw, `runtime.routes[${index}]`);
		const method = oneOf(route.method, `runtime.routes[${index}].method`, [
			"GET",
			"POST",
			"PATCH",
			"DELETE",
		] as const);
		const action = oneOf(route.action, `runtime.routes[${index}].action`, [
			"health",
			"read",
			"increment",
			"reset",
			"list",
			"create",
			"delete",
			"toggle",
			"enqueue",
			"drain",
			"greet",
			"signup",
			"login",
			"logout",
			"me",
			"listProducts",
			"checkout",
			"listOrders",
			"adminListUsers",
		] as const);
		const resource =
			route.resource === undefined
				? undefined
				: string(route.resource, `runtime.routes[${index}].resource`);
		if (resource !== undefined && !(resource in resources)) {
			throw new TypeError(
				`runtime.routes[${index}] references an unknown resource`,
			);
		}
		const parsed: MutableRuntimeRoute = {
			method,
			path: string(route.path, `runtime.routes[${index}].path`),
			action,
		};
		if (resource !== undefined) parsed.resource = resource;
		if (route.key !== undefined) {
			parsed.key = string(route.key, `runtime.routes[${index}].key`);
		}
		return parsed;
	});
	return { schemaVersion: "hobo.try-runtime/v1", resources, routes };
}

function references(
	value: JsonValue | undefined,
	label: string,
	known: Set<string>,
): string[] {
	const values = strings(value, label);
	if (values.some((id) => !known.has(id))) {
		throw new TypeError(`${label} references an unknown Yard`);
	}
	return values;
}

function record(value: JsonValue | undefined, label: string): JsonObject {
	if (!isJsonObject(value)) {
		throw new TypeError(`${label} must be an object`);
	}
	return value;
}

function string(value: JsonValue | undefined, label: string): string {
	if (!isJsonString(value) || value.length === 0) {
		throw new TypeError(`${label} must be a non-empty string`);
	}
	return value;
}

function strings(value: JsonValue | undefined, label: string): string[] {
	if (!isJsonArray(value)) {
		throw new TypeError(`${label} must be a string array`);
	}
	const out: string[] = [];
	for (const entry of value) {
		if (!isJsonString(entry)) {
			throw new TypeError(`${label} must be a string array`);
		}
		out.push(entry);
	}
	return [...new Set(out)];
}

function boolean(value: JsonValue | undefined, label: string): boolean {
	if (!isJsonBoolean(value)) throw new TypeError(`${label} must be boolean`);
	return value;
}

function integer(
	value: JsonValue | undefined,
	label: string,
	minimum: number,
): number {
	const parsed = finiteNumber(value, label, minimum);
	if (!Number.isInteger(parsed)) {
		throw new TypeError(`${label} must be an integer >= ${minimum}`);
	}
	return parsed;
}

function finiteNumber(
	value: JsonValue | undefined,
	label: string,
	minimum: number,
): number {
	if (!isJsonNumber(value) || !Number.isFinite(value) || value < minimum) {
		throw new TypeError(`${label} must be a finite number >= ${minimum}`);
	}
	return value;
}

function parseUiKind(value: string): ExampleUiKind {
	for (const choice of [
		"counter",
		"hello",
		"notes",
		"todos",
		"queue",
		"saas",
	] as const) {
		if (choice === value) return choice;
	}
	throw new TypeError(
		"meta.ui must be counter, hello, notes, todos, queue, or saas",
	);
}

function oneOf<const T extends readonly string[]>(
	value: JsonValue | undefined,
	label: string,
	choices: T,
): T[number] {
	if (!isJsonString(value)) throw new TypeError(`${label} is invalid`);
	for (const choice of choices) {
		if (choice === value) return choice;
	}
	throw new TypeError(`${label} is invalid`);
}

function isMissingFile(error: Error): boolean {
	if (!("code" in error)) return false;
	return (error as NodeErrno).code === "ENOENT";
}
