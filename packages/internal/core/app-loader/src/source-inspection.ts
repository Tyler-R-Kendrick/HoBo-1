import { realpath } from "node:fs/promises";
import { sha256Bytes, stableStringify } from "@hobo/app-build";
import { isJsonObject, isJsonString, parseJsonValue } from "@hobo/core/json";
import {
	checkInspectionRequest,
	checkProjectImport,
	checkProjectRoot,
} from "./_generated/cue/apploader/parse.js";
import type {
	ImportSettings,
	InspectionRequest,
	ProjectImport,
	ProjectKind,
} from "./_generated/cue/apploader/types.js";
import {
	checkEntrypoint,
	checkOutput,
	chooseRoot,
	metadata,
	SourceRefusal,
	sourceFiles,
} from "./source-files.js";

export const sourceImportExample = {
	schema: "hobo.import/v1",
	root: ".",
	defaults: { port: 4000 },
	staging: { port: 4100 },
} as const satisfies ProjectImport;
const digest = <T>(value: T) =>
	sha256Bytes(Buffer.from(stableStringify(value)));
type Inventory = Awaited<ReturnType<typeof sourceFiles>>;

function declaration(body: Buffer | undefined) {
	if (!body) return undefined;
	const result = checkProjectImport(parseJsonValue(body.toString("utf8")));
	if (!result.ok)
		throw new SourceRefusal(
			"Invalid hobo.import.json. Use hobo.import/v1 with root and defaults. Remove unsupported fields and credentials.",
		);
	return result.value;
}

function kinds({ digests }: Inventory) {
	const options = new Map<ProjectKind, string>();
	for (const [file, kind] of [
		["index.html", "static"],
		["package.json", "node"],
		["requirements.txt", "python"],
		["pyproject.toml", "python"],
		["go.mod", "go"],
		["Dockerfile", "docker"],
		["hobo.bindle.json", "bindle"],
	] as const)
		if (digests.has(file)) options.set(kind, file);
	return options;
}

function resolveSettings(request: InspectionRequest, manifest?: ProjectImport) {
	const env = request.environment;
	const override = env ? manifest?.[env] : undefined;
	const effective = { ...manifest?.defaults, ...override, ...request.settings };
	const from = (field: keyof ImportSettings, fallback: string) => {
		if (request.settings?.[field] !== undefined) return "invocation";
		if (override?.[field] !== undefined) return `hobo.import.json/${env}`;
		if (manifest?.defaults[field] !== undefined)
			return "hobo.import.json/defaults";
		return fallback;
	};
	return { effective, from };
}

function nodeBuild(inventory: Inventory, settings: ImportSettings) {
	const data = parseJsonValue(inventory.bodies.get("package.json") ?? "");
	if (!isJsonObject(data))
		throw new SourceRefusal("Provide a JSON object in package.json.");
	const scripts = isJsonObject(data.scripts) ? data.scripts : {};
	const deps = isJsonObject(data.dependencies) ? data.dependencies : {};
	const dev = isJsonObject(data.devDependencies) ? data.devDependencies : {};
	const framework =
		["next", "astro", "vite", "express"].find(
			(name) => Object.hasOwn(deps, name) || Object.hasOwn(dev, name),
		) ?? "node";
	const declared = isJsonString(data.packageManager)
		? data.packageManager.split("@")[0]
		: undefined;
	const locks = inventory.lockfiles;
	if (!settings.manager && !declared && locks.size > 1)
		throw new SourceRefusal(
			"Multiple package managers. Set manager explicitly.",
		);
	const manager =
		settings.manager ?? declared ?? locks.keys().next().value ?? "npm";
	if (
		!["npm", "pnpm", "yarn", "bun"].includes(manager) ||
		(!settings.manager && declared && locks.size && !locks.has(manager))
	)
		throw new SourceRefusal(
			"Check packageManager and select a matching lockfile.",
		);
	const build =
		isJsonString(scripts.build) && scripts.build.length > 0
			? [manager, "run", "build"]
			: [];
	const start =
		isJsonString(scripts.start) && scripts.start.length > 0
			? [manager, "run", "start"]
			: inventory.digests.has("server.js")
				? ["node", "server.js"]
				: inventory.digests.has("index.js")
					? ["node", "index.js"]
					: [];
	const output =
		framework === "next"
			? ".next"
			: framework === "vite" || framework === "astro"
				? "dist"
				: ".";
	return {
		framework,
		manager,
		managerEvidence: declared
			? "package.json/packageManager"
			: (locks.get(manager) ?? "Node default"),
		build,
		start,
		output,
		port: 3000,
		missing: [
			...(!locks.has(manager) ? ["Commit a matching lockfile."] : []),
			...(!start.length && !(build.length && output === "dist")
				? ["Define scripts.start or add server.js."]
				: []),
		],
	};
}

function proposal(
	kind: ProjectKind,
	inventory: Inventory,
	settings: ImportSettings,
) {
	const { digests, bodies } = inventory;
	if (kind !== "node" && settings.manager)
		throw new SourceRefusal("Manager only applies to Node projects.");
	const base = {
		manager: null,
		managerEvidence: "not required",
		build: [] as string[],
		start: [] as string[],
		output: ".",
		port: 8080,
		missing: [] as string[],
	};
	switch (kind) {
		case "node":
			return nodeBuild(inventory, settings);
		case "static":
			return { ...base, framework: "static" };
		case "image":
			return { ...base, framework: "OCI", port: null };
		case "go":
			return {
				...base,
				framework: "Go modules",
				build: ["go", "build", "-o", "app", "."],
				start: ["./app"],
				missing: digests.has("main.go")
					? []
					: ["Select the Go module with main.go."],
			};
		case "python": {
			const entry = ["main.py", "app.py"].find((file) => digests.has(file));
			return {
				...base,
				framework: "Python",
				build: digests.has("requirements.txt")
					? ["python", "-m", "pip", "install", "-r", "requirements.txt"]
					: ["python", "-m", "pip", "install", "."],
				start: entry ? ["python", entry] : [],
				port: 8000,
				missing: entry
					? []
					: ["Select a directory containing main.py or app.py."],
			};
		}
		case "docker": {
			const port = Number(
				/^\s*EXPOSE\s+(\d{1,5})(?:\/tcp)?\s*$/imu.exec(
					bodies.get("Dockerfile") ?? "",
				)?.[1],
			);
			return {
				...base,
				framework: "Dockerfile",
				build: ["docker", "build", "."],
				port: port > 0 && port <= 65535 ? port : null,
			};
		}
		case "bindle": {
			if (settings.port !== undefined || settings.output !== undefined)
				throw new SourceRefusal(
					"Use the native HoBo planner to configure output and ports for this manifest.",
				);
			const manifest = parseJsonValue(bodies.get("hobo.bindle.json") ?? "");
			if (
				!isJsonObject(manifest) ||
				manifest.schemaVersion !== "hobo.bindle/v1" ||
				!isJsonString(manifest.entrypoint) ||
				manifest.entrypoint === "." ||
				!checkProjectRoot(manifest.entrypoint).ok
			)
				throw new SourceRefusal(
					"Use the native HoBo planner for this hobo.bindle.json. Import cannot replace its declarations.",
				);
			return {
				...base,
				framework: "HoBo",
				entry: manifest.entrypoint,
				build: ["hobo", "build"],
				port: null,
			};
		}
	}
}

export type SnapshotAuthority = (
	request: Readonly<{ root: string; metadataDigest: string }>,
) => Promise<{ metadataDigest: string; snapshotDigest: string }>;
async function inspect(
	directory: string,
	request: InspectionRequest,
	measure?: SnapshotAuthority,
) {
	const image = request.image;
	if (image && request.root)
		throw new SourceRefusal("Choose an image or a project root.");
	const base = image ? "" : await realpath(directory);
	const manifest = image
		? undefined
		: declaration(await metadata(base, "hobo.import.json"));
	const root =
		request.root ?? manifest?.root ?? (image ? "." : await chooseRoot(base));
	if (manifest && root !== manifest.root)
		throw new SourceRefusal(
			"Resolve the conflicting declared project root before import.",
		);
	const files: Inventory = image
		? { digests: new Map(), bodies: new Map(), lockfiles: new Map() }
		: await sourceFiles(base, root);
	const options = kinds(files);
	if (image) options.set("image", "OCI digest");
	const { effective, from } = resolveSettings(request, manifest);
	const kind =
		effective.kind ??
		(options.has("bindle")
			? "bindle"
			: options.size === 1
				? options.keys().next().value
				: undefined);
	if (!kind || !options.has(kind))
		throw new SourceRefusal(
			options.size > 1
				? "Ambiguous source. Select kind explicitly."
				: "Select a root with a supported runtime or specify a pinned image.",
		);
	if (options.has("bindle") && kind !== "bindle")
		throw new SourceRefusal(
			"A HoBo manifest already owns this project. Use its native planner.",
		);
	const evidence = options.get(kind) ?? "";
	const spec = proposal(kind, files, effective);
	if ("entry" in spec) await checkEntrypoint(base, root, spec.entry);
	const inputs = Object.fromEntries(files.digests);
	const sourceDigest = image ? image.split("@")[1] : digest({ root, inputs });
	if (
		!sourceDigest ||
		(manifest?.sourceDigest && manifest.sourceDigest !== sourceDigest)
	)
		throw new SourceRefusal(
			"Stale sourceDigest. Review the selected inputs and update the pin.",
		);
	const port = effective.port ?? spec.port;
	const missing = [
		...spec.missing,
		...(port === null && kind !== "bindle" ? ["Set the listening port."] : []),
	];
	const settings = {
		root,
		kind,
		framework: spec.framework,
		manager: spec.manager,
		build: spec.build,
		start: spec.start,
		output: effective.output ?? spec.output,
		port,
	};
	if (!image) await checkOutput(base, root, settings.output);
	const origin = {
		root: request.root
			? "invocation"
			: manifest
				? "hobo.import.json"
				: image
					? "OCI digest"
					: "project discovery",
		kind: from("kind", evidence),
		framework: evidence,
		manager: from("manager", spec.managerEvidence),
		build: evidence,
		start: evidence,
		output: from("output", evidence),
		port: from("port", evidence),
	};
	let snapshotDigest = image ? sourceDigest : null;
	if (!image && measure && !missing.length) {
		const witness = await measure({ root, metadataDigest: sourceDigest });
		if (
			witness.metadataDigest !== sourceDigest ||
			!isJsonString(witness.snapshotDigest) ||
			!/^sha256:[a-f0-9]{64}$/u.test(witness.snapshotDigest)
		)
			throw new SourceRefusal(
				"Recheck the selected metadata against the immutable checkout.",
			);
		snapshotDigest = witness.snapshotDigest;
		await checkOutput(base, root, settings.output);
	}
	const proposed = {
		snapshotDigest,
		...settings,
		sourceDigest,
		inputs,
		image: image ?? null,
		environment: request.environment ?? null,
	};
	const planDigest = digest(proposed);
	return {
		ok: true as const,
		settings,
		origin,
		missing,
		sourceDigest,
		planDigest,
		requiresSnapshot: snapshotDigest === null,
		buildRequest:
			missing.length || !snapshotDigest
				? null
				: { ...proposed, snapshotDigest },
	};
}

export async function inspectSource(
	directory: string,
	input: InspectionRequest = {},
	measure?: SnapshotAuthority,
) {
	try {
		const request = checkInspectionRequest(input);
		if (!request.ok)
			throw new SourceRefusal(
				"Use a project-relative root, supported settings and an immutable repository@sha256 image.",
			);
		return await inspect(directory, request.value, measure);
	} catch (error) {
		return {
			ok: false as const,
			reason:
				error instanceof SourceRefusal
					? error.message
					: "Check the selected directory, readable files and valid JSON metadata.",
		};
	}
}
