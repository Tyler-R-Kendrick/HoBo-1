import type { APIRoute } from "astro";
import { nav } from "../nav";
import deploymentRuntime from "../reference/deployment-runtime.md?raw";

const pages = import.meta.glob<string>("./**/*.md", {
	query: "?raw",
	import: "default",
	eager: true,
});

const SITE = "https://hobo-labs.github.io/HoBo";

const slugToFile = (slug: string) => {
	if (slug === "/architecture/") return deploymentRuntime;
	const trimmed = slug.replace(/^\/|\/$/g, "");
	const index = `./${trimmed}/index.md`.replace(/^\.\/\/index/, "./index");
	return pages[`./${trimmed}.md`] ?? pages[index];
};

const stripFrontmatter = (md: string) =>
	md.replace(/^---\n[\s\S]*?\n---\n/, "").trim();

export const GET: APIRoute = async () => {
	const sections: string[] = [
		"# HoBo — full documentation",
		"",
		"> The complete HoBo docs as one markdown document, in reading order.",
		`> The condensed briefing lives at ${SITE}/llms.txt.`,
		"",
	];

	for (const group of nav) {
		for (const item of group.items) {
			const raw = slugToFile(item.slug);
			if (!raw) continue;
			sections.push(
				"---",
				"",
				`<!-- ${group.label} · ${item.label} · ${SITE}${item.slug} -->`,
				"",
				stripFrontmatter(raw),
				"",
			);
		}
	}

	return new Response(sections.join("\n"), {
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
};
