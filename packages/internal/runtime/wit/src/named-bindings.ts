/* oxlint-disable anti-slop/no-runtime-typeof */
import { readFileSync } from "node:fs";
import { types } from "node:util";
import { digestSource, parseToolchainLock } from "./index.js";
import { parseJsonValue } from "./json.js";

export const NAMED_BINDING_KINDS = Object.freeze({
	kv: Object.freeze({ file: "hobo-keyvalue", interface: "store" }),
	bucket: Object.freeze({ file: "hobo-blobstore", interface: "store" }),
	queue: Object.freeze({ file: "hobo-queue", interface: "queue" }),
	topics: Object.freeze({
		file: "hobo-durable-messaging",
		interface: "messaging",
	}),
	websocket: Object.freeze({ file: "hobo-websocket", interface: "sockets" }),
	job: Object.freeze({ file: "hobo-job", interface: "job" }),
	notification: Object.freeze({
		file: "hobo-notification",
		interface: "notification",
	}),
	scheduler: Object.freeze({ file: "hobo-scheduler", interface: "scheduler" }),
} as const);
export type NamedBindingKind = keyof typeof NAMED_BINDING_KINDS;
export interface NamedBindingDeclaration {
	readonly name: string;
	readonly kind: NamedBindingKind;
}

function isKind(value: string): value is NamedBindingKind {
	return Object.hasOwn(NAMED_BINDING_KINDS, value);
}

function body(kind: NamedBindingKind): string {
	const entry = NAMED_BINDING_KINDS[kind];
	const path = `wit/deps/${entry.file}/${entry.file}.wit`;
	const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
	const lock = parseToolchainLock(
		parseJsonValue(
			readFileSync(new URL("../wit-lock.json", import.meta.url), "utf8"),
		),
	);
	const pins = lock.witDeps.filter(
		(pin) =>
			pin.path === path &&
			pin.interfaceName === entry.interface &&
			pin.namespace === "hobo" &&
			pin.packageName === entry.file.slice(5) &&
			pin.version === "0.1.0",
	);
	if (pins.length !== 1 || pins[0]?.sha256 !== digestSource(source))
		throw new Error("named_bindings.canonical_digest_mismatch");
	const marker = `interface ${entry.interface} {`;
	const start = source.indexOf(marker);
	const end = source.indexOf("\n}", start + marker.length);
	if (
		start < 0 ||
		end < 0 ||
		source.indexOf(marker, start + marker.length) >= 0
	)
		throw new Error("named_bindings.invalid_canonical_interface");
	const text = source.slice(start + marker.length, end);
	if (/^\s*use\s/mu.test(text))
		throw new Error("named_bindings.external_type_dependency");
	return text;
}

export function renderNamedBindleImports(
	bindings: readonly NamedBindingDeclaration[],
): string {
	if (
		types.isProxy(bindings) ||
		!Array.isArray(bindings) ||
		Object.getPrototypeOf(bindings) !== Array.prototype ||
		bindings.length < 1 ||
		bindings.length > 64 ||
		Reflect.ownKeys(bindings).length !== bindings.length + 1
	)
		throw new RangeError("named_bindings.invalid_declarations");
	const names = new Set<string>();
	const imports: string[] = [];
	for (let index = 0; index < bindings.length; index++) {
		const field = Object.getOwnPropertyDescriptor(bindings, String(index));
		const value = field?.value;
		if (
			!field?.enumerable ||
			!Object.hasOwn(field, "value") ||
			typeof value !== "object" ||
			value === null ||
			types.isProxy(value) ||
			Reflect.ownKeys(value).length !== 2
		)
			throw new TypeError("named_bindings.invalid_declaration");
		const nameField = Object.getOwnPropertyDescriptor(value, "name");
		const kindField = Object.getOwnPropertyDescriptor(value, "kind");
		const name = nameField?.value;
		const kind = kindField?.value;
		if (
			!nameField?.enumerable ||
			!Object.hasOwn(nameField, "value") ||
			!kindField?.enumerable ||
			!Object.hasOwn(kindField, "value") ||
			typeof name !== "string" ||
			name.length > 64 ||
			!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(name) ||
			names.has(name) ||
			typeof kind !== "string" ||
			kind.length > 16 ||
			!isKind(kind)
		)
			throw new TypeError("named_bindings.invalid_declaration");
		names.add(name);
		imports.push(`import %${name}: interface {${body(kind)}\n}`);
	}
	return imports.join("\n");
}
/* oxlint-enable anti-slop/no-runtime-typeof */
