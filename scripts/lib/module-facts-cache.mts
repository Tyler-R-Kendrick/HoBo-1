import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { ModuleFacts } from "./test-import-specifiers.mts";

const RETAINED_MINIMUM = 20_000;

export interface ModuleFactsCache {
	read(file: string, source: string, compute: () => ModuleFacts): ModuleFacts;
	save(): void;
}

function fingerprintOf(root: string): string {
	const hash = createHash("sha256");
	for (const input of [
		"scripts/lib/test-import-specifiers.mts",
		"node_modules/typescript/package.json",
	]) {
		hash.update(input);
		hash.update("\0");
		try {
			hash.update(readFileSync(path.join(root, input)));
		} catch {
			hash.update("missing");
		}
		hash.update("\0");
	}
	return hash.digest("hex");
}

export function moduleFactsCache(
	root: string,
	directory: string,
): ModuleFactsCache {
	const file = path.join(directory, "module-facts.json");
	const fingerprint = fingerprintOf(root);
	let previous = new Map<string, ModuleFacts>();
	try {
		const stored = JSON.parse(readFileSync(file, "utf8"));
		if (stored?.fingerprint === fingerprint && Array.isArray(stored.entries))
			previous = new Map(stored.entries);
	} catch {
		previous = new Map();
	}
	const used = new Map<string, ModuleFacts>();
	let changed = false;
	return {
		read(name, source, compute) {
			const key = createHash("sha256")
				.update(name)
				.update("\0")
				.update(source)
				.digest("base64url");
			const known = used.get(key) ?? previous.get(key);
			if (known !== undefined) {
				used.set(key, known);
				return known;
			}
			const facts = compute();
			used.set(key, facts);
			changed = true;
			return facts;
		},
		save() {
			if (!changed) return;
			const entries = [...used];
			for (const entry of previous) {
				if (entries.length >= Math.max(RETAINED_MINIMUM, used.size * 3)) break;
				if (!used.has(entry[0])) entries.push(entry);
			}
			try {
				mkdirSync(directory, { recursive: true });
				const temporary = `${file}.${process.pid}.tmp`;
				writeFileSync(temporary, JSON.stringify({ fingerprint, entries }));
				renameSync(temporary, file);
			} catch {
				return;
			}
		},
	};
}
