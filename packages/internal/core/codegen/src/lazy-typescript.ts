import { createRequire } from "node:module";
import type ts from "typescript";

type TypeScript = typeof ts;

const require = createRequire(import.meta.url);
let loaded: TypeScript | undefined;

function load(): TypeScript {
	if (loaded !== undefined) return loaded;
	const compiler: TypeScript = require("typescript");
	loaded = compiler;
	return compiler;
}

export const typescript = new Proxy({} as TypeScript, {
	get: (_target, key: keyof TypeScript) => load()[key],
});

export default typescript;
