import { resolve } from "node:path";
import { isJsonNumber } from "@hobo/core/json";
import type ts from "typescript";
import { typescript } from "./lazy-typescript.js";

export interface DeclarationCache {
	acquire(
		file: string,
		options: ts.CompilerOptions,
		text: string,
		languageVersion: ts.ScriptTarget | ts.CreateSourceFileOptions,
	): ts.SourceFile;
	readonly size: number;
}

export const DECLARATION_CACHE_LIMIT = 2048;

interface Held {
	readonly source: ts.SourceFile;
	readonly file: string;
	readonly options: ts.CompilerOptions;
	readonly scriptKind: ts.ScriptKind;
	readonly format: ts.ResolutionMode;
}

export function createDeclarationCache(
	limit = DECLARATION_CACHE_LIMIT,
): DeclarationCache {
	const registry = typescript.createDocumentRegistry(
		typescript.sys.useCaseSensitiveFileNames,
		typescript.sys.getCurrentDirectory(),
	);
	const held = new Map<string, Held>();
	let revision = 0;
	const release = (entry: Held) =>
		registry.releaseDocument(
			entry.file,
			entry.options,
			entry.scriptKind,
			entry.format,
		);
	return {
		get size() {
			return held.size;
		},
		acquire(file, options, text, languageVersion) {
			const format = isJsonNumber(languageVersion)
				? undefined
				: languageVersion.impliedNodeFormat;
			const key = `${registry.getKeyForCompilationSettings(options)}\0${format ?? ""}\0${resolve(file)}`;
			const previous = held.get(key);
			held.delete(key);
			if (previous) {
				if (previous.source.text === text) {
					held.set(key, previous);
					return previous.source;
				}
				release(previous);
			}
			const source = registry.acquireDocument(
				file,
				options,
				typescript.ScriptSnapshot.fromString(text),
				String(++revision),
				typescript.ScriptKind.TS,
				languageVersion,
			);
			held.set(key, {
				source,
				file,
				options,
				scriptKind: typescript.ScriptKind.TS,
				format,
			});
			for (const [oldest, entry] of held) {
				if (held.size <= limit) break;
				held.delete(oldest);
				release(entry);
			}
			return source;
		},
	};
}
