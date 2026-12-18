import { nodeSqliteProvider } from "../../packages/internal/providers/data/node-sqlite/src/provider.ts";

globalThis.hoboSqliteProvider ??= {
	...nodeSqliteProvider,
	installModule: new URL(
		"../../packages/internal/providers/data/node-sqlite/dist/install.js",
		import.meta.url,
	).href,
};
