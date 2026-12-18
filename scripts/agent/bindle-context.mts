import { readFileSync } from "node:fs";

const guidance = readFileSync(
	new URL("../../AGENTS.md", import.meta.url),
	"utf8",
);
const section = guidance
	.replaceAll("\r\n", "\n")
	.split("\n## Bindles and Yards\n")[1]
	?.split("\n## ")[0];
if (!section?.trim()) throw new Error("Missing Bindles and Yards in AGENTS.md");
const additionalContext = section.trim().replaceAll("\n", " ");

console.log(
	JSON.stringify(
		process.argv[2] === "cursor"
			? { additional_context: additionalContext }
			: {
					hookSpecificOutput: {
						hookEventName: "SessionStart",
						additionalContext,
					},
				},
	),
);
