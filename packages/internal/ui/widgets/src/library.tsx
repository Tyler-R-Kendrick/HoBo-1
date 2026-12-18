import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { z } from "zod";
import {
	checkAction,
	checkWidget,
	type ParsedAction,
} from "./_generated/cue/dashboard_widgets/parse.js";
import { definitions } from "./_generated/cue/dashboard_widgets/schema.js";
import type { WidgetView } from "./_generated/cue/dashboard_widgets/types.js";
import { ActionButton, WidgetFrame } from "./views.js";

type JsonSchema = z.core.JSONSchema.JSONSchema;

const cueDefinitions = definitions.$defs as Record<string, JsonSchema>;

function definitionProps(
	name: keyof typeof definitions.$defs,
	refs: Readonly<Record<string, z.ZodType>> = {},
) {
	const { properties = {}, required = [] } = cueDefinitions[name] ?? {};
	const mandatory = new Set(required);
	const keys = Object.keys(properties).sort(
		(a, b) => Number(mandatory.has(b)) - Number(mandatory.has(a)),
	);
	return z.object(
		Object.fromEntries(
			keys.map((key) => {
				const property = properties[key] ?? {};
				const field =
					refs[key] ??
					z.fromJSONSchema(
						property === true || property === false
							? property
							: { ...property, $defs: cueDefinitions },
					);
				return [key, mandatory.has(key) ? field : field.optional()];
			}),
		),
	);
}

export type WidgetViews = ReadonlyMap<string, WidgetView>;

export type ActionRequest = (action: ParsedAction) => void;

export function createWidgetLibrary(
	views: () => WidgetViews,
	onAction?: ActionRequest,
) {
	const Widget = defineComponent({
		name: "Widget",
		description:
			"One read-only HoBo widget. kind is status, count, timeseries, table or log; source is the HoBo MCP observation tool it reads, such as monitoring-health; span is 1 to 4 grid columns.",
		props: definitionProps("Widget"),
		component: ({ props }) => {
			const widget = checkWidget(props);
			return widget.ok ? (
				<WidgetFrame
					widget={widget.value}
					view={views().get(widget.value.id)}
				/>
			) : null;
		},
	});
	const ToolAction = defineComponent({
		name: "ToolAction",
		description:
			"A button that calls one HoBo MCP tool once, only after the person confirms. tool is the tool name, such as drift; summary says in plain words what the call will do; input holds the tool's arguments as strings, numbers or booleans.",
		props: definitionProps("Action"),
		component: ({ props }) => {
			const action = checkAction(props);
			return action.ok ? (
				<ActionButton action={action.value} onAction={onAction} />
			) : null;
		},
	});
	const Dashboard = defineComponent({
		name: "Dashboard",
		description:
			"A titled grid of up to 24 HoBo widgets, with up to 8 optional actions.",
		props: definitionProps("Dashboard", {
			widgets: z.array(Widget.ref),
			actions: z.array(ToolAction.ref),
		}),
		component: ({ props, renderNode }) => (
			<section data-slot="dashboard">
				<h2 data-slot="dashboard-title">{String(props.title ?? "")}</h2>
				{props.actions ? (
					<div data-slot="dashboard-actions">{renderNode(props.actions)}</div>
				) : null}
				<div data-slot="dashboard-grid">{renderNode(props.widgets)}</div>
			</section>
		),
	});
	return createLibrary({
		root: "Dashboard",
		components: [Dashboard, Widget, ToolAction],
	});
}
