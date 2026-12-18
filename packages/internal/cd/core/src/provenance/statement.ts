import {
	type ProvenanceStatement,
	parseProvenanceStatement,
} from "@hobo/registry";
import { type JsonValue, parseJsonText } from "../artifacts/json.js";

export type StatementResult =
	| Readonly<{ ok: true; statement: ProvenanceStatement }>
	| Readonly<{ ok: false; detail: string }>;

const decoder = new TextDecoder("utf-8", { fatal: true });

export function parseStatement(bytes: Uint8Array): StatementResult {
	let raw: JsonValue | undefined;
	try {
		raw = parseJsonText(decoder.decode(bytes));
	} catch {
		raw = undefined;
	}
	if (raw === undefined)
		return { ok: false, detail: "the statement is not UTF-8 JSON" };
	const parsed = parseProvenanceStatement(raw);
	if (!parsed.ok)
		return {
			ok: false,
			detail: parsed.errors
				.map((error) => `${error.code}: ${error.message}`)
				.join("; "),
		};
	return { ok: true, statement: parsed.statement };
}
