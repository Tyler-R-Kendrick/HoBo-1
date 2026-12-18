import { type JsonObject, parseJsonObject } from "../json.js";
import {
	type CapabilitySlot,
	type SlotBinding,
	slotBinding,
} from "./capability-slot.js";

function present<Options extends object>(options: Options): JsonObject {
	return Object.fromEntries(
		Object.entries(options).filter(([, value]) => value !== undefined),
	);
}
export function slotProduct<Options extends object>(
	slot: CapabilitySlot,
	profile: string,
	productId: string,
	properties: (options: Options) => JsonObject = present,
) {
	return (options?: Options): SlotBinding =>
		slotBinding({
			slot,
			profile,
			productId,
			properties:
				options === undefined || options === null ? {} : properties(options),
		});
}
function copyProperties(properties: JsonObject) {
	return parseJsonObject(JSON.stringify(properties));
}
export type SlotCatalog = Readonly<
	Partial<Record<CapabilitySlot, readonly SlotBinding[]>>
>;

export interface YardBindingRow {
	readonly profile: string;
	readonly productId?: string;
	readonly connectivityId?: string;
	readonly properties: JsonObject;
}

export function yardBindingRows(
	catalog: SlotCatalog,
	project: (properties: JsonObject) => JsonObject = copyProperties,
): readonly YardBindingRow[] {
	const rows: YardBindingRow[] = [];
	for (const bindings of Object.values(catalog)) {
		for (const binding of bindings ?? []) {
			rows.push(
				Object.freeze({
					profile: binding.profile,
					...(binding.productId !== undefined
						? { productId: binding.productId }
						: undefined),
					...(binding.connectivityId !== undefined
						? { connectivityId: binding.connectivityId }
						: undefined),
					properties: project(binding.properties),
				}),
			);
		}
	}
	rows.sort(
		(left, right) =>
			compare(left.profile, right.profile) ||
			compare(left.productId ?? "", right.productId ?? "") ||
			compare(left.connectivityId ?? "", right.connectivityId ?? ""),
	);
	return Object.freeze(rows);
}

function compare(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
