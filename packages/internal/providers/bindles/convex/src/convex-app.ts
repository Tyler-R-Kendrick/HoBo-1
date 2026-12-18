import type { ProviderAnnotation } from "@hobo/bindles";
import { isJsonString, type JsonValue } from "@hobo/core/json";
import { COMPONENT_METADATA } from "@hobo/runtime-core";

export const CONVEX_WEBAPP_METADATA = Symbol.for("hobo.webapp.convex");
export const WEBAPP_META = Symbol.for("hobo.webapp.meta");
export const WEBAPP_OPTION = "webapp" as const;

export type ConvexWebAppMeta = {
	readonly framework: "convex";
	readonly root: string;
};

const convexWebAppMetadata = new WeakMap<object, ConvexWebAppMeta>();

const METADATA_SYMBOL =
	(Symbol as { metadata?: symbol }).metadata ?? Symbol.for("Symbol.metadata");

export function convexApp(root: string): new () => object {
	const trimmed = isJsonString(root) ? root.trim() : "";
	if (!trimmed)
		throw new TypeError("convexApp(root) requires a non-empty path");

	const meta: ConvexWebAppMeta = Object.freeze({
		framework: "convex",
		root: trimmed,
	});

	class ConvexApp {}
	convexWebAppMetadata.set(ConvexApp, meta);
	Object.defineProperty(ConvexApp, CONVEX_WEBAPP_METADATA, {
		value: meta,
		enumerable: false,
	});
	Object.defineProperty(ConvexApp, WEBAPP_META, {
		value: meta,
		enumerable: false,
	});
	Object.defineProperty(ConvexApp, METADATA_SYMBOL, {
		value: {
			[COMPONENT_METADATA]: {
				intent: `convex:${trimmed}`,
				name: "ConvexApp",
				operations: [],
			},
		},
		configurable: true,
	});
	return ConvexApp;
}

export function convexMetaOf(binding: JsonValue): ConvexWebAppMeta | undefined {
	if (!(binding instanceof Function)) return undefined;
	return convexWebAppMetadata.get(binding);
}

export function convexAnnotation(meta: ConvexWebAppMeta): ProviderAnnotation {
	return Object.freeze({
		provider: "hobo",
		option: WEBAPP_OPTION,
		config: Object.freeze({
			framework: meta.framework,
			root: meta.root,
		}),
	});
}

export function isConvexWebAppAnnotation(
	annotation: ProviderAnnotation,
): boolean {
	return (
		annotation.provider === "hobo" &&
		annotation.option === WEBAPP_OPTION &&
		annotation.config?.framework === "convex" &&
		isJsonString(annotation.config?.root)
	);
}

export function convexRootFromAnnotations(
	annotations: readonly ProviderAnnotation[],
): string {
	const hit = annotations.find(isConvexWebAppAnnotation);
	const root = hit?.config.root;
	if (!isJsonString(root) || root.length === 0) {
		throw new Error("Bindle web Kit missing convexApp(root) annotation");
	}
	return root;
}
