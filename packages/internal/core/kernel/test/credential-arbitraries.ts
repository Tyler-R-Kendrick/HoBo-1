import fc from "fast-check";
import type { JsonObject, JsonValue } from "../src/json.js";

const CREDENTIAL_KEY_PATTERN =
	/(secret|password|token|credential|private[_-]?key|api[_-]?key)/i;

const CREDENTIAL_BASES = [
	"secret",
	"password",
	"token",
	"credential",
	"private_key",
	"private-key",
	"privatekey",
	"api_key",
	"api-key",
	"apikey",
] as const;

const safeKeyArb = fc
	.stringMatching(/^[a-z][a-z0-9]{0,6}$/u)
	.filter((key) => key.length > 0 && !CREDENTIAL_KEY_PATTERN.test(key));

const jsonScalarArb = fc.oneof(
	fc.constant(null),
	fc.boolean(),
	fc.integer(),
	fc.double({ noNaN: true, noDefaultInfinity: true }),
	fc.string(),
);

const jsonValueArb: fc.Arbitrary<JsonValue> = fc.letrec<{ value: JsonValue }>(
	(tie) => ({
		value: fc.oneof(
			{ maxDepth: 3 },
			jsonScalarArb,
			fc.array(tie("value"), { maxLength: 3 }),
			fc.dictionary(safeKeyArb, tie("value"), { maxKeys: 4 }),
		),
	}),
).value;

export const safePropertiesArb = fc.dictionary(safeKeyArb, jsonValueArb, {
	maxKeys: 5,
});

const credentialKeyArb = fc
	.tuple(
		fc.constantFrom(...CREDENTIAL_BASES),
		fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
		fc.stringMatching(/^[a-z]{0,4}$/u),
		fc.stringMatching(/^[a-z]{0,4}$/u),
	)
	.map(([base, casing, prefix, suffix]) => {
		const cased = [...base]
			.map((char, index) =>
				casing[index % casing.length] === true ? char.toUpperCase() : char,
			)
			.join("");
		return `${prefix}${cased}${suffix}`;
	});

export const hiddenCredentialArb = fc
	.tuple(
		credentialKeyArb,
		fc.array(fc.tuple(safeKeyArb, fc.boolean()), { maxLength: 4 }),
		jsonScalarArb,
		safePropertiesArb,
	)
	.map(([credentialKey, wrappers, payload, siblings]) => {
		let node: JsonObject = { ...siblings, [credentialKey]: payload };
		for (const [key, insideArray] of wrappers) {
			node = insideArray ? { [key]: [null, node] } : { [key]: node };
		}
		return { credentialKey, properties: node };
	});
