import { create } from "@bufbuild/protobuf";
import { convertUnits } from "@hobo/economics-calculator";
import { type Quantity, QuantitySchema } from "./_generated/pricing_pb.js";

export function convertQuantity(
	quantity: Quantity | undefined,
	targetUnit: string,
): Quantity | undefined {
	if (quantity === undefined) return undefined;
	const decimal = convertUnits(quantity.decimal, quantity.unit, targetUnit);
	return decimal === undefined
		? undefined
		: create(QuantitySchema, { decimal, unit: targetUnit });
}
