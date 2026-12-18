import { resolve } from "node:path";
import { build } from "esbuild";

const home = resolve(import.meta.dirname, "..");
const deps = resolve(
	home,
	"../../../packages/internal/ui/connect/node_modules",
);
await build({
	absWorkingDir: home,
	entryPoints: ["ui/app.tsx"],
	outdir: "dist",
	platform: "browser",
	target: "es2022",
	format: "esm",
	jsx: "automatic",
	bundle: true,
	minify: true,
	alias: {
		react: resolve(deps, "react"),
		"react-dom": resolve(deps, "react-dom"),
	},
	nodePaths: [deps],
	loader: { ".webp": "file", ".svg": "file", ".woff2": "file" },
});
