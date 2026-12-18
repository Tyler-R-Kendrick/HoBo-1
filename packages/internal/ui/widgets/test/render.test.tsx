// @vitest-environment jsdom
import { Renderer } from "@openuidev/react-lang";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createWidgetLibrary, parseWidgetView } from "../src/index.js";

afterEach(cleanup);

it("renders a composed dashboard from the views the app supplies, as text", () => {
	const views = new Map([
		[
			"incidents",
			parseWidgetView({
				observedAtMs: 0,
				tone: "error",
				items: [{ label: "<b>checkout</b> 5xx", tone: "error" }],
			}),
		],
		["releases", parseWidgetView({ observedAtMs: 0, items: [] })],
	]);
	const library = createWidgetLibrary(() => views);
	render(
		<Renderer
			library={library}
			response={`root = Dashboard("Release health", [incidents, releases, health])
releases = Widget("releases", "table", "monitoring-releases", "Deployments")
incidents = Widget("incidents", "table", "monitoring-incidents", "Open incidents", 2)
health = Widget("health", "status", "monitoring-health", "Service health")`}
		/>,
	);
	expect(screen.getByRole("heading", { name: "Release health" })).toBeTruthy();
	expect(screen.getByText("<b>checkout</b> 5xx")).toBeTruthy();
	expect(screen.getByText("Loading")).toBeTruthy();
	expect(screen.getByText("None reported")).toBeTruthy();
});

it("renders an action as a button that hands the parsed action to the app", () => {
	const requested: string[] = [];
	const program = `root = Dashboard("Release control", [releases], [drift])
releases = Widget("releases", "table", "monitoring-releases", "Deployments")
drift = ToolAction("check-drift", "Compare the deployed Bindle with its declared state.", "Check drift", "drift", {camp: "prod"})`;
	const { rerender } = render(
		<Renderer
			library={createWidgetLibrary(
				() => new Map(),
				(action) => requested.push(`${action.tool} ${action.input?.camp}`),
			)}
			response={program}
		/>,
	);
	const button = screen.getByRole("button", { name: "Check drift" });
	expect(button.getAttribute("title")).toBe(
		"Compare the deployed Bindle with its declared state.",
	);
	fireEvent.click(button);
	expect(requested).toEqual(["drift prod"]);
	rerender(
		<Renderer
			library={createWidgetLibrary(() => new Map())}
			response={program}
		/>,
	);
	expect(
		screen
			.getByRole("button", { name: "Check drift" })
			.hasAttribute("disabled"),
	).toBe(true);
});
