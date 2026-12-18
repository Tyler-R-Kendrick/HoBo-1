import type { APIRoute } from "astro";
import { appDirectory } from "../../../lib/examples/directory-source.js";
import {
	badgeId,
	htmlText,
	type Intent,
	intents,
} from "../../../lib/examples/handoff.js";

export async function getStaticPaths() {
	const { directory } = await appDirectory();
	const paths = [];
	const modes: Intent[] = ["try", "compare", "deploy"];
	for (const app of directory.apps)
		for (const mode of modes) {
			if (mode === "try" && app.mode !== "browser") continue;
			paths.push({
				params: { badge: badgeId(app, mode) },
				props: { label: `${intents[mode]} · ${app.title}` },
			});
		}
	return paths;
}

type Props = Awaited<ReturnType<typeof getStaticPaths>>[number]["props"];

export const GET: APIRoute<Props> = ({ props }) => {
	const text = htmlText(props.label);
	const width = 102 + props.label.length * 9;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 44" width="${width}" height="44" role="img" aria-label="${text}">
		<title>${text}</title>
		<rect x="1" y="1" width="${width - 2}" height="42" rx="8" fill="#101010" stroke="#f2f1ec" stroke-width="2"/>
		<rect x="5" y="5" width="66" height="34" rx="5" fill="#f2f1ec"/>
		<g font-family="Arial, sans-serif" font-weight="700" text-anchor="middle">
			<text x="38" y="28" fill="#101010" font-size="18">HoBo</text>
			<text x="${(width + 70) / 2}" y="27" fill="#f2f1ec" font-size="16">${text}</text>
		</g>
	</svg>`;
	return new Response(svg, {
		headers: { "Content-Type": "image/svg+xml; charset=utf-8" },
	});
};
