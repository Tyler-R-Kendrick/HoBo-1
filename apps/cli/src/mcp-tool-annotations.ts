export interface McpToolAnnotations {
	readonly title: string;
	readonly readOnlyHint: boolean;
	readonly destructiveHint: boolean;
	readonly openWorldHint: boolean;
}

const READ_ONLY_ROLES: ReadonlySet<string> = new Set([
	"read-only",
	"diagnostics",
	"observer",
	"observability",
]);

const DESTRUCTIVE_TOOLS: ReadonlySet<string> = new Set(["down", "erase"]);

export function toolTitle(name: string): string {
	const words = name.split(/[-_]/u).filter((word) => word.length > 0);
	const sentence = words.join(" ");
	return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export function toolAnnotations(
	tool: Readonly<{ name: string; role: string }>,
	monitoring: boolean,
): McpToolAnnotations {
	const readOnly =
		READ_ONLY_ROLES.has(tool.role) || (monitoring && tool.role !== "operator");
	return {
		title: toolTitle(tool.name),
		readOnlyHint: readOnly,
		destructiveHint: !readOnly && DESTRUCTIVE_TOOLS.has(tool.name),
		openWorldHint: !readOnly,
	};
}
