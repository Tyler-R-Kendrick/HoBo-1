import type { AstroIntegration } from "astro";
import { unified } from "@astrojs/markdown-remark";
import { defineConfig } from "astro/config";
import rehypeAutolinkHeadings from "rehype-autolink-headings";
import rehypeSlug from "rehype-slug";

import { tsImport } from "tsx/esm/api";
import { temporaryStationApiPlugin } from "./scripts/vite-temporary-station-api.mts";

function browserWitRuntime(): AstroIntegration {
	return {
		name: "hobo-browser-wit-runtime",
		hooks: {
			"astro:build:start": async () => {
				const script = new URL(
					"./scripts/build-browser-wit-runtime.mts",
					import.meta.url,
				);
				const { buildBrowserWitRuntime } = await tsImport(
					script.href,
					import.meta.url,
				);
				await buildBrowserWitRuntime();
			},
		},
	};
}

export default defineConfig({
	integrations: [browserWitRuntime()],
	site: "https://tyler-r-kendrick.github.io",
	base: "/HoBo",
	trailingSlash: "ignore",
	vite: {
		plugins: [temporaryStationApiPlugin()],
		esbuild: {
			supported: { decorators: false },
		},
	},
	markdown: {
		processor: unified({
			rehypePlugins: [
				rehypeSlug,
				[
					rehypeAutolinkHeadings,
					{
						behavior: "append",
						properties: { class: "heading-anchor", ariaHidden: "true", tabIndex: -1 },
						content: { type: "text", value: "#" },
					},
				],
			],
		}),
		shikiConfig: {
			themes: {
				light: "github-light-high-contrast",
				dark: "github-dark-high-contrast",
			},
			defaultColor: false,
		},
	},
});
