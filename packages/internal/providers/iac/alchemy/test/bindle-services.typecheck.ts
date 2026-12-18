import type * as Effect from "effect/Effect";
import { mapBindleToAlchemy } from "../src/bindle.js";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "../src/bindle-contract.js";

interface FirstService {
	readonly first: unique symbol;
}
interface SecondService {
	readonly second: unique symbol;
}
declare const bindle: BindleForAlchemy<string, object>;
declare const first: AlchemyPrimitiveMapper<string, object, FirstService>;
declare const second: AlchemyPrimitiveMapper<string, object, SecondService>;
const mapped = mapBindleToAlchemy(
	bindle,
	{ first, second },
	{ assessRequirements: () => ({ status: "supported" }) },
);
type Equal<Left, Right> =
	(<Value>() => Value extends Left ? 1 : 2) extends <
		Value,
	>() => Value extends Right ? 1 : 2
		? true
		: false;
type Assert<Value extends true> = Value;
export type ServicesArePreserved = Assert<
	Equal<Effect.Services<typeof mapped>, FirstService | SecondService>
>;
