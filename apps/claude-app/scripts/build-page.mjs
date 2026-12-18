import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist", "page");
mkdirSync(out, { recursive: true });

await build({
	entryPoints: [path.join(root, "src", "main.tsx")],
	outfile: path.join(out, "app.js"),
	bundle: true,
	format: "esm",
	platform: "browser",
	target: "es2022",
	jsx: "automatic",
	minify: true,
	legalComments: "linked",
	define: { "process.env.NODE_ENV": '"production"' },
	logLevel: "warning",
});

await build({
	entryPoints: [path.join(root, "src", "styles.css")],
	outfile: path.join(out, "app.css"),
	bundle: true,
	loader: { ".woff2": "file" },
	assetNames: "[name]",
	minify: true,
	logLevel: "warning",
});

copyFileSync(
	path.join(root, "public", "index.html"),
	path.join(out, "index.html"),
);
