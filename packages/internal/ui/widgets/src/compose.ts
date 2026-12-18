import { createParser, type ElementNode } from "@openuidev/react-lang";
import {
	type ParsedDashboard,
	parseDashboard,
} from "./_generated/cue/dashboard_widgets/parse.js";
import { bindDashboard } from "./bind.js";
import type { createWidgetLibrary } from "./library.js";

export type Composition =
	| Readonly<{ ok: true; dashboard: ParsedDashboard }>
	| Readonly<{ ok: false; problems: readonly string[] }>;

type WidgetLibrary = ReturnType<typeof createWidgetLibrary>;

function parseElementRecord(root: ElementNode) {
	return JSON.parse(
		JSON.stringify(root.props, (_key, value) =>
			value?.type === "element" ? value.props : value,
		),
	);
}

export function composeDashboard(
	library: WidgetLibrary,
	program: string,
	servedTools: Iterable<string>,
): Composition {
	const result = createParser(library.toJSONSchema(), library.root).parse(
		program,
	);
	const problems = result.meta.errors.map(
		(error) => `${error.code}: ${error.message}`,
	);
	if (result.meta.incomplete)
		problems.push("incomplete: the program ended early");
	if (result.meta.unresolved.length > 0)
		problems.push(`unresolved: ${result.meta.unresolved.join(", ")}`);
	const root = result.root;
	if (root?.typeName !== "Dashboard")
		problems.push("no-root: expected a Dashboard");
	if (problems.length > 0 || !root) return { ok: false, problems };
	const check = (() => {
		try {
			return {
				dashboard: parseDashboard(parseElementRecord(root)),
			};
		} catch (error) {
			return {
				problem: error instanceof Error ? error.message : String(error),
			};
		}
	})();
	if ("problem" in check)
		return { ok: false, problems: [`schema: ${check.problem}`] };
	const binding = bindDashboard(check.dashboard, servedTools);
	return binding.ok
		? binding
		: {
				ok: false,
				problems: binding.unavailable.map((source) => `unavailable: ${source}`),
			};
}
