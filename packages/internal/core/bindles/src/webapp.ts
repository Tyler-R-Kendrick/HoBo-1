import { isJsonObject, isJsonString, type JsonValue } from "@hobo/core/json";
import type { ComponentBinding, ProviderAnnotation } from "./types.js";

export const WEBAPP_OPTION = "webapp" as const;
export const WEBAPP_META = Symbol.for("hobo.webapp.meta");

type WebAppMeta = { framework?: JsonValue; root?: JsonValue };

type BindingSymbolBag = ComponentBinding & {
	readonly [key: symbol]: WebAppMeta | undefined;
};

function isBindingSymbolBag(
	value: ComponentBinding,
): value is BindingSymbolBag {
	return value instanceof Function;
}

function readMeta(
	binding: ComponentBinding,
	symbol: symbol,
): WebAppMeta | undefined {
	if (!isBindingSymbolBag(binding)) return undefined;
	const meta = binding[symbol];
	return meta && isJsonObject(meta) ? meta : undefined;
}

export function webAppAnnotationFromBinding(
	binding: ComponentBinding | undefined,
): ProviderAnnotation | undefined {
	if (!(binding instanceof Function)) return undefined;
	const meta =
		readMeta(binding, WEBAPP_META) ??
		Object.getOwnPropertySymbols(binding)
			.filter((symbol) => Symbol.keyFor(symbol)?.startsWith("hobo.webapp."))
			.map((symbol) => readMeta(binding, symbol))
			.find((value) => value !== undefined);
	if (!meta) return undefined;
	if (!isJsonString(meta.framework) || meta.framework.length === 0) {
		return undefined;
	}
	if (!isJsonString(meta.root) || meta.root.length === 0) return undefined;
	return Object.freeze({
		provider: "hobo",
		option: WEBAPP_OPTION,
		config: Object.freeze({ framework: meta.framework, root: meta.root }),
	});
}

export function isWebAppAnnotation(annotation: ProviderAnnotation): boolean {
	return annotation.provider === "hobo" && annotation.option === WEBAPP_OPTION;
}
