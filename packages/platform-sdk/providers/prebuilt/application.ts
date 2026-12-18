import type { JsonValue } from "@hobo/core";
import {
	type CapabilityRequirementInput,
	parseCapabilityRequirement,
} from "@hobo/manifest-profiles";
import { z } from "zod";

const nonempty = z.string().min(1);
const profile = z.strictObject({
	profileId: nonempty,
	versionRange: nonempty.optional(),
});
const value = z.union([z.boolean(), z.number(), nonempty, z.array(nonempty)]);
const constraint = { key: nonempty, value };
const requirements = z.strictObject({
	requiredProfiles: z.array(profile).min(1),
	preferredProfiles: z.array(profile.extend({ weight: z.number() })).optional(),
	prohibitedProfiles: z.array(profile).optional(),
	runtime: z
		.strictObject({
			required: nonempty.optional(),
			allowed: z.array(nonempty).optional(),
			preferred: z.array(nonempty).optional(),
		})
		.optional(),
	realization: z
		.strictObject({
			allowNative: z.boolean().optional(),
			allowPack: z.boolean().optional(),
			allowBridge: z.boolean().optional(),
		})
		.optional(),
	features: z
		.array(
			z.strictObject({
				...constraint,
				operator: z.enum([
					"equals",
					"at-least",
					"at-most",
					"one-of",
					"includes-all",
				]),
				necessity: z.enum(["required", "preferred"]),
			}),
		)
		.optional(),
	guarantees: z
		.array(
			z.strictObject({
				...constraint,
				operator: z.enum(["equals", "at-least", "one-of"]),
			}),
		)
		.optional(),
	portability: z
		.strictObject({
			requireStandardBinding: z.boolean().optional(),
			requireExportProfile: z.boolean().optional(),
			requiredMigrationProfiles: z.array(nonempty).optional(),
		})
		.optional(),
	trustRef: nonempty.optional(),
});
export const serviceName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
export const serviceRequirements = {
	requirement: z
		.custom<CapabilityRequirementInput>(
			(input) => requirements.safeParse(input).success,
		)
		.optional(),
	dependsOn: z.array(serviceName).max(32).optional(),
};

export const APPLICATION_PORT = "hobo.application/v1";
const maxFiles = 254;
const pathPart = /^[a-zA-Z0-9_@][a-zA-Z0-9_.@+ -]*$/u;
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const sensitive = /\.(?:pem|p12|pfx|jks|keystore|key)$/iu;

function safeName(name: string) {
	return (
		name.length <= 230 &&
		!sensitive.test(name) &&
		name
			.split("/")
			.every((p) => pathPart.test(p) && !reserved.test(p) && !/[. ]$/u.test(p))
	);
}
export const applicationFileName = z.string().refine(safeName);
export const applicationKind = z.enum([
	"static",
	"service",
	"native",
	"oci",
	"worker",
	"lambda",
	"desktop",
	"ios",
	"android",
]);
const serviceFields = {
	kind: applicationKind,
	platform: z.enum(["linux", "darwin", "win32", "android", "ios", "portable"]),
	arch: z.enum(["arm64", "x64", "universal"]),
	entry: applicationFileName,
	files: z.array(applicationFileName).min(1).max(maxFiles),
	...serviceRequirements,
};
const spec = z.strictObject({
	schemaVersion: z.literal(APPLICATION_PORT),
	migrationId: z
		.string()
		.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u)
		.optional(),
	bindle: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u),
	version: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/u),
	...serviceFields,
	services: z
		.array(
			z.strictObject({
				...serviceFields,
				name: serviceName,
				directory: applicationFileName,
			}),
		)
		.min(1)
		.max(31)
		.optional(),
});
export type ApplicationSpec = z.infer<typeof spec>;
export type ApplicationBundle = Readonly<{
	spec: ApplicationSpec;
	resource?: string;
	files: ReadonlyMap<string, Uint8Array>;
	entry: Uint8Array;
}>;

export function validateApplication(input: JsonValue | ApplicationSpec) {
	const parsed = spec.safeParse(input);
	if (!parsed.success)
		throw new Error(
			"Invalid application manifest. Check the package fields and relative file names.",
		);
	const value = parsed.data;
	serviceOrder(value);
	const all = retainedFiles(value);
	if (all.length > maxFiles || all.some((path) => !safeName(path)))
		throw new Error("Invalid Bindle member paths.");
	for (const service of [value, ...(value.services ?? [])]) {
		const { kind, entry, platform, files } = service;
		if (!files.includes(entry)) throw new Error("Missing service entry.");
		validateService(kind, entry, platform, files);
	}
	validatePaths(all);
	return value;
}
function validatePaths(files: string[]) {
	const paths = new Set(files.map((f) => f.toLowerCase()));
	if (
		paths.size !== files.length ||
		[...paths].some((f) =>
			f
				.split("/")
				.some((_, i, parts) => i > 0 && paths.has(parts.slice(0, i).join("/"))),
		)
	)
		throw new Error("Overlapping Bindle member paths.");
}
function validateService(
	kind: ApplicationSpec["kind"],
	entry: string,
	platform: string,
	files: string[],
) {
	if (
		(kind === "ios" && (platform !== "ios" || !entry.endsWith(".ipa"))) ||
		(kind === "android" &&
			(platform !== "android" || !entry.endsWith(".aab"))) ||
		((kind === "desktop" || kind === "native") &&
			!["win32", "linux", "darwin"].includes(platform)) ||
		(kind === "lambda" && !entry.endsWith(".zip")) ||
		(kind === "static" && entry !== "index.html") ||
		(["ios", "android", "desktop", "lambda", "oci", "worker"].includes(kind) &&
			files.length !== 1)
	)
		throw new Error(
			"The entry or platform is incompatible with the requested package kind.",
		);
	files.sort();
}

export function serviceOrder(spec: ApplicationSpec) {
	const nodes = [
		{
			name: "application",
			dependsOn: spec.dependsOn,
			requirement: spec.requirement,
		},
		...(spec.services ?? []),
	];
	const names = new Set(nodes.map((node) => node.name));
	if (names.size !== nodes.length) throw new Error("Duplicate Bindle service.");
	for (const node of nodes) {
		const deps = node.dependsOn ?? [];
		if (
			new Set(deps).size !== deps.length ||
			deps.some((dep) => !names.has(dep))
		)
			throw new Error("Unknown or duplicate service dependency.");
		if (node.requirement) parseCapabilityRequirement(node.requirement);
	}
	const order = new Set<string>();
	while (order.size < nodes.length) {
		const next = nodes.find(
			(node) =>
				!order.has(node.name) &&
				node.dependsOn?.every((dep) => order.has(dep)) !== false,
		);
		if (!next) throw new Error("Cyclic Bindle services.");
		order.add(next.name);
	}
	return [...order];
}

export function retainedFiles(spec: ApplicationSpec) {
	return [
		...spec.files,
		...(spec.services ?? []).flatMap((service) =>
			service.files.map((file) => `${service.directory}/${file}`),
		),
	].sort();
}

export function applicationServices(app: ApplicationBundle) {
	const { services, ...primary } = app.spec;
	if (!services && app.files.size === primary.files.length) return [app];
	return serviceOrder(app.spec).map((resource) => {
		const service = services?.find((s) => s.name === resource);
		const spec = service
			? {
					...primary,
					...service,
					dependsOn: service.dependsOn,
					requirement: service.requirement,
				}
			: primary;
		const files = new Map<string, Uint8Array>();
		for (const path of spec.files) {
			const bytes = app.files.get(
				service ? `${service.directory}/${path}` : path,
			);
			if (!bytes) throw new Error("Missing Bindle service member.");
			files.set(path, bytes);
		}
		const entry = files.get(spec.entry);
		if (!entry?.length) throw new Error("Empty Bindle service entry.");
		return { spec, files, entry, resource };
	});
}
