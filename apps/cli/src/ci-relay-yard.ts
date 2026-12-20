import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	refusedEnvKeyReason,
	refusedEnvValueReason,
} from "@hobo/cloud-vercel/vercel-env-policy";
import { isYard, type Yard } from "@hobo-labs/platform-sdk/orchestration";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "./json.js";
import { typeCheckTypeScriptModule } from "./typescript-module-import.js";

export const RELAY_YARD_SOURCE_CANDIDATES = [
	"deploy/yard.js",
	"deploy/yard.mjs",
	"deploy/yard.ts",
	"deploy/yard.mts",
] as const;

export const VERCEL_MARKETPLACE_CONNECTIVITY = "vercel.marketplace/v1";

export type RelayTarget = "preview" | "production";

export interface MarketplaceAttachment {
	readonly profile: string;
	readonly integration: string;
	readonly resource: string;
}

export interface PlacedBinding {
	readonly profile: string;
	readonly productId: string;
	readonly connectivityId: string;
	readonly selected: boolean;
	readonly settings: readonly string[];
	readonly inputs: readonly string[];
	readonly provisioning: string;
}

export interface RelayPlacement {
	readonly yard: string;
	readonly camp: string;
	readonly providerId: string;
	readonly regions: readonly string[];
	readonly project?: string;
	readonly repository?: string;
	readonly rootDirectory?: string;
	readonly productionOrigin?: string;
	readonly settings: ReadonlyMap<string, string>;
	readonly inputs: readonly string[];
	readonly bindings: readonly PlacedBinding[];
	readonly attachments: readonly MarketplaceAttachment[];
}

export class RelayPlacementRefusal extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "RelayPlacementRefusal";
		this.code = code;
	}
}

function refuse(code: string, message: string): never {
	throw new RelayPlacementRefusal(code, message);
}

async function importYardModule(absolute: string): Promise<object> {
	const url = pathToFileURL(absolute).href;
	if (!/\.m?ts$/u.test(absolute)) return import(url);
	const directory = new URL(".", url).href;
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (
				!context.parentURL?.startsWith(directory) ||
				!specifier.startsWith(".") ||
				!/\.m?js$/u.test(specifier)
			)
				return next(specifier, context);
			try {
				return next(specifier, context);
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!("code" in error) ||
					error.code !== "ERR_MODULE_NOT_FOUND"
				)
					throw error;
				return next(specifier.replace(/\.(m?)js$/u, ".$1ts"), context);
			}
		},
	});
	try {
		return await import(url);
	} finally {
		hooks.deregister();
	}
}

export async function loadRelayJoinedYards(
	projectDir: string,
	relay: Yard,
	junctionModuleExportName = "relayJunction",
): Promise<readonly Yard[]> {
	for (const candidate of RELAY_YARD_SOURCE_CANDIDATES) {
		const absolute = path.join(projectDir, candidate);
		if (!existsSync(absolute)) continue;
		if (/\.m?ts$/u.test(absolute)) await typeCheckTypeScriptModule(absolute);
		const module = await importYardModule(absolute);
		const declared = Object.entries(module).find(
			([name]) => name === junctionModuleExportName,
		)?.[1];
		if (
			!isJsonObject(declared) ||
			declared.kind !== "junction" ||
			declared.contract !== "hobo.junction-objects/v1" ||
			!isJsonArray(declared.yards)
		)
			return [];
		const members: readonly JsonValue[] = declared.yards;
		if (!members.some((member) => isYard(member) && member === relay))
			return [];
		return members.flatMap((member) =>
			isYard(member) && member.name !== relay.name ? [member] : [],
		);
	}
	return [];
}

export async function loadRelayYard(
	projectDir: string,
): Promise<Yard | undefined> {
	for (const candidate of RELAY_YARD_SOURCE_CANDIDATES) {
		const absolute = path.join(projectDir, candidate);
		if (!existsSync(absolute)) continue;
		if (/\.m?ts$/u.test(absolute)) await typeCheckTypeScriptModule(absolute);
		let module: object;
		try {
			module = await importYardModule(absolute);
		} catch {
			return refuse(
				"HOBO_CI_DEPLOY_YARD_UNREADABLE",
				`${candidate} could not be imported. Use only TypeScript that Node's type stripping runs (no enums, namespaces or parameter properties), or build it first.`,
			);
		}
		const exported = Object.entries(module).find(
			([name]) => name === "default",
		)?.[1];
		if (!isYard(exported))
			return refuse(
				"HOBO_CI_DEPLOY_YARD_UNREADABLE",
				`${candidate} does not export a Yard as its default export. Default-export the configured object from the provider module.`,
			);
		return exported;
	}
	return undefined;
}

type PropertyBag =
	| Yard["bindings"][number]["properties"]
	| Yard["camps"][number]["resolverConfig"]["properties"];

function settingsOf(
	where: string,
	properties: PropertyBag,
): ReadonlyMap<string, string> {
	const raw = properties.settings;
	if (raw === undefined) return new Map();
	if (!isJsonObject(raw))
		return refuse(
			"HOBO_CI_DEPLOY_BINDING_MALFORMED",
			`${where}: properties.settings must map setting names to string values.`,
		);
	const settings = new Map<string, string>();
	for (const [name, value] of Object.entries(raw)) {
		if (!isJsonString(value))
			return refuse(
				"HOBO_CI_DEPLOY_BINDING_MALFORMED",
				`${where}: the setting ${name} must have a string value.`,
			);
		const byName = refusedEnvKeyReason(name);
		if (byName !== undefined)
			return refuse(
				"HOBO_CI_DEPLOY_SETTING_REFUSED",
				`${where} projects the setting ${name}, whose name ${byName}. A binding projects configuration, never a credential.`,
			);
		const byValue = refusedEnvValueReason(value);
		if (byValue !== undefined)
			return refuse(
				"HOBO_CI_DEPLOY_SETTING_REFUSED",
				`${where} projects a value for ${name} that ${byValue}.`,
			);
		settings.set(name, value);
	}
	return settings;
}

function inputsOf(where: string, properties: PropertyBag): readonly string[] {
	const raw = properties.inputs;
	if (raw === undefined) return [];
	const malformed = () =>
		refuse(
			"HOBO_CI_DEPLOY_BINDING_MALFORMED",
			`${where}: properties.inputs must list setting names.`,
		);
	if (!isJsonArray(raw)) return malformed();
	const names: string[] = [];
	for (const entry of raw) {
		if (!isJsonString(entry)) return malformed();
		names.push(entry);
	}
	for (const name of names) {
		const byName = refusedEnvKeyReason(name);
		if (byName !== undefined)
			return refuse(
				"HOBO_CI_DEPLOY_SETTING_REFUSED",
				`${where} asks for the input ${name}, whose name ${byName}. An input is configuration, never a credential.`,
			);
	}
	return [...new Set(names)].sort();
}

function attachmentOf(
	row: Yard["bindings"][number],
): MarketplaceAttachment | undefined {
	if (row.connectivityId !== VERCEL_MARKETPLACE_CONNECTIVITY) return undefined;
	const { integration, resource } = row.properties;
	if (
		!isJsonString(integration) ||
		!/^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?$/u.test(integration) ||
		!isJsonString(resource) ||
		!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(resource)
	)
		return refuse(
			"HOBO_CI_DEPLOY_BINDING_MALFORMED",
			`The ${row.profile} row attached through the Vercel Marketplace must name its integration slug and its resource.`,
		);
	return { profile: row.profile, integration, resource };
}

function placementProperty(yard: Yard, key: string): string | undefined {
	const value = yard.properties[key];
	return isJsonString(value) && value !== "" ? value : undefined;
}

export function resolveRelayPlacement(
	yard: Yard,
	target: RelayTarget,
	joined: readonly Yard[] = [],
): RelayPlacement {
	const camps = yard.camps.filter((entry) => entry.envType === target);
	if (camps.length === 0)
		return refuse(
			"HOBO_CI_DEPLOY_NO_CAMP",
			`Yard ${yard.name} has no Camp for ${target}. Add camp("${target}", { envType: "${target}", require: [...] }) to it.`,
		);
	if (camps.length > 1)
		return refuse(
			"HOBO_CI_DEPLOY_NO_CAMP",
			`Yard ${yard.name} has ${camps.length} Camps for ${target} (${camps.map((entry) => entry.id).join(", ")}); a target must name one.`,
		);
	const [camp] = camps;
	if (camp === undefined)
		return refuse("HOBO_CI_DEPLOY_NO_CAMP", `No Camp for ${target}.`);

	const key = (row: Yard["bindings"][number]) =>
		`${row.profile}\u0000${row.productId ?? ""}\u0000${row.connectivityId ?? ""}`;
	const rows = [yard, ...joined]
		.flatMap((member) => member.bindings.map((row) => ({ row, member })))
		.sort((a, b) =>
			key(a.row) < key(b.row) ? -1 : key(a.row) > key(b.row) ? 1 : 0,
		);
	const chosen = new Set<Yard["bindings"][number]>();
	for (const profile of camp.require) {
		const first = rows.find((entry) => entry.row.profile === profile);
		if (first === undefined)
			return refuse(
				"HOBO_CI_DEPLOY_BINDING_UNAVAILABLE",
				`Camp ${camp.id} requires ${profile}, and neither Yard ${yard.name} nor a Yard joined to it has a row for it.`,
			);
		chosen.add(first.row);
	}

	const settings = new Map<string, string>();
	const inputs = new Set<string>();
	const attachments: MarketplaceAttachment[] = [];
	const projectSettings = (
		where: string,
		from: ReadonlyMap<string, string>,
	) => {
		for (const [name, value] of from) {
			const earlier = settings.get(name);
			if (earlier !== undefined && earlier !== value)
				refuse(
					"HOBO_CI_DEPLOY_BINDING_CONFLICT",
					`${where} sets ${name}, which another chosen binding of Camp ${camp.id} sets differently. Rows are a set: two that disagree are an authoring defect.`,
				);
			settings.set(name, value);
		}
	};
	const bindings = rows.map(({ row, member }): PlacedBinding => {
		const where = `The ${row.profile} row (${row.productId ?? row.connectivityId ?? "-"}) of Yard ${member.name}`;
		const rowSettings = settingsOf(where, row.properties);
		const rowInputs = inputsOf(where, row.properties);
		const attachment = attachmentOf(row);
		const selected = chosen.has(row);
		if (selected) {
			projectSettings(where, rowSettings);
			for (const name of rowInputs) inputs.add(name);
			if (attachment !== undefined) attachments.push(attachment);
		}
		return {
			profile: row.profile,
			productId: row.productId ?? "",
			connectivityId: row.connectivityId ?? "",
			selected,
			settings: [...rowSettings.keys()].sort(),
			inputs: rowInputs,
			provisioning:
				attachment !== undefined ? `marketplace:${attachment.integration}` : "",
		};
	});
	projectSettings(
		`Camp ${camp.id}`,
		settingsOf(`Camp ${camp.id}`, camp.resolverConfig.properties),
	);
	for (const name of inputs)
		if (settings.has(name))
			refuse(
				"HOBO_CI_DEPLOY_BINDING_CONFLICT",
				`Camp ${camp.id} both sets ${name} and asks the deploy for it.`,
			);

	const project = placementProperty(yard, "project");
	const repository = placementProperty(yard, "repository");
	const rootDirectory = placementProperty(yard, "rootDirectory");
	const productionOrigin = placementProperty(yard, "productionOrigin");
	return Object.freeze({
		yard: yard.name,
		camp: camp.id,
		providerId: yard.providerId,
		regions: yard.regions,
		...(project !== undefined ? { project } : undefined),
		...(repository !== undefined ? { repository } : undefined),
		...(rootDirectory !== undefined ? { rootDirectory } : undefined),
		...(productionOrigin !== undefined ? { productionOrigin } : undefined),
		settings,
		inputs: [...inputs].sort(),
		bindings,
		attachments,
	});
}
