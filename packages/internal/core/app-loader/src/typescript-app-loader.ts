import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	parseBuildManifest,
	projectFile,
	sha256Bytes,
	sourceSnapshot,
} from "@hobo/app-build";
import { type BindleDefinition, bindle } from "@hobo/bindles";
import { BindleImportError } from "@hobo/cli-shell/errors";
import type { JsonValue } from "@hobo/core";
import { isJsonObject, isJsonString, parseJsonValue } from "@hobo/core/json";
import { textDigest } from "ts-autocode-grounding";

type AppFetchHandler = (request: Request) => Response | Promise<Response>;

interface AppHttpRequest {
	readonly path: string;
	readonly method: string;
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: JsonValue;
	readonly request: Request;
}

interface AppHttpResponse {
	readonly status: number;
	readonly headers?: HeadersInit;
	readonly body?: JsonValue | BodyInit;
}

interface RunPort {
	run(
		request: AppHttpRequest,
	): AppHttpResponse | Response | Promise<AppHttpResponse | Response>;
}

export interface AppHttpModule {
	readonly api?: RunPort;
	readonly fetch?: AppFetchHandler;
	readonly default?: AppFetchHandler | { readonly fetch?: AppFetchHandler };
	readonly getAppModule?: (path: string) => AppHttpModule;
}

function runHandler(port: RunPort): AppFetchHandler {
	return async (request) => {
		const url = new URL(request.url);
		const text = ["GET", "HEAD"].includes(request.method)
			? ""
			: await request.clone().text();
		let body: JsonValue = text;
		if (
			text &&
			request.headers.get("content-type")?.includes("application/json")
		) {
			body = JSON.parse(text) as JsonValue;
		}
		const result = await port.run({
			path: `${url.pathname}${url.search}`,
			method: request.method,
			url: request.url,
			headers: Object.fromEntries(request.headers),
			body,
			request,
		});
		if (result instanceof Response) return result;
		const headers = new Headers(result.headers);
		const value = result.body;
		if (value === null || value === undefined || isJsonString(value))
			return new Response(value, { status: result.status, headers });
		if (
			isJsonObject(value) ||
			Array.isArray(value) ||
			value === true ||
			value === false ||
			Number.isFinite(value)
		) {
			if (!headers.has("content-type"))
				headers.set("content-type", "application/json; charset=utf-8");
			return new Response(JSON.stringify(value), {
				status: result.status,
				headers,
			});
		}
		return new Response(value as BodyInit, { status: result.status, headers });
	};
}

export function httpDefinitionFromModule(
	name: string,
	module: AppHttpModule,
): BindleDefinition | null {
	let handler: AppFetchHandler | undefined;
	if (module.api?.run instanceof Function) handler = runHandler(module.api);
	else if (module.fetch instanceof Function)
		handler = module.fetch.bind(module);
	else if (module.default instanceof Function) handler = module.default;
	else if (module.default?.fetch instanceof Function)
		handler = module.default.fetch.bind(module.default);
	if (!handler) return null;
	const fetch = handler;
	return bindle(name, (b) => ({
		api: b
			.api(() => fetch)
			.with({
				provider: "hobo",
				option: "endpoint",
				config: { external: true },
			}),
	}));
}

async function importApp(file: string): Promise<AppHttpModule> {
	return (await import(pathToFileURL(file).href)) as AppHttpModule;
}

async function packagedModule(
	project: string,
	entrypoint: string,
): Promise<AppHttpModule | null> {
	const entry = ".hobo/build/node-app/app.mjs";
	const manifestPath = join(project, ".hobo/build/build-manifest.json");
	if (!existsSync(manifestPath) || !existsSync(join(project, entry)))
		return null;
	const manifest = parseBuildManifest(
		parseJsonValue(await readFile(manifestPath, "utf8")),
	);
	const artifacts = manifest.artifacts.filter(
		(artifact) => artifact.kind === "node-app",
	);
	if (!artifacts.some((artifact) => artifact.path === entry))
		throw new Error(
			"Node application entrypoint is missing from the build manifest",
		);
	for (const artifact of artifacts) {
		const file = projectFile(project, artifact.path);
		if (sha256Bytes(await readFile(file)) !== artifact.digest)
			throw new Error(
				`Built application artifact digest mismatch: ${artifact.path}`,
			);
	}
	const snapshot = await sourceSnapshot(project);
	for (const { path, file, expected } of snapshot.files) {
		if (!existsSync(file)) continue;
		const bytes = await readFile(file);
		if (
			(snapshot.rawBytes
				? sha256Bytes(bytes)
				: textDigest(bytes.toString("utf8"))) !== expected
		)
			throw new Error(
				`Built application is stale for authored source: ${path}; run hobo codegen and hobo build`,
			);
	}
	const module = await importApp(projectFile(project, entry));
	if (!(module.getAppModule instanceof Function))
		throw new Error("Built application does not export getAppModule");
	const selected = module.getAppModule(entrypoint);
	if (!selected)
		throw new Error(
			`Built application does not contain declared entrypoint: ${entrypoint}`,
		);
	return selected;
}

export async function loadTypeScriptHttpDefinition(
	project: string,
): Promise<BindleDefinition | null> {
	const metadataPath = join(project, "hobo.bindle.json");
	if (!existsSync(metadataPath)) return null;
	const metadata = parseJsonValue(await readFile(metadataPath, "utf8"));
	if (
		!isJsonObject(metadata) ||
		metadata.schemaVersion !== "hobo.bindle/v1" ||
		!isJsonString(metadata.entrypoint)
	)
		return null;
	const name =
		isJsonString(metadata.name) && metadata.name
			? metadata.name
			: basename(project);
	const source = projectFile(project, metadata.entrypoint);
	try {
		if (existsSync(source)) {
			try {
				const definition = httpDefinitionFromModule(
					name,
					await importApp(source),
				);
				if (definition) return definition;
			} catch (error) {
				const missingSource = (await sourceSnapshot(project)).files.some(
					({ file }) => !existsSync(file),
				);
				const code = Object(error).code;
				if (
					code !== "ERR_UNKNOWN_FILE_EXTENSION" &&
					!(code === "ERR_MODULE_NOT_FOUND" && missingSource)
				)
					throw error;
			}
		}
		const module = await packagedModule(project, metadata.entrypoint);
		return module ? httpDefinitionFromModule(name, module) : null;
	} catch (error) {
		throw new BindleImportError(source, error);
	}
}
