// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
	type ActionCaller,
	HoboApp,
	type ObservationWatcher,
} from "../src/index.js";

afterEach(cleanup);

const program = `root = Dashboard("Release control", [releases], [drift])
releases = Widget("releases", "table", "monitoring-releases", "Deployments", 2)
drift = ToolAction("check-drift", "Compare the deployed Bindle with its declared state.", "Check drift", "drift", {camp: "prod"})`;

const watcher: ObservationWatcher = { watchTool: () => () => {} };

function recordingCaller(text: string) {
	const calls: unknown[] = [];
	const caller: ActionCaller = {
		callTool: async (server, tool, input) => {
			calls.push({ server, tool, input });
			return { content: [{ type: "text", text }] };
		},
	};
	return { caller, calls };
}

it("asks the person before calling the tool, then calls it once", async () => {
	const { caller, calls } = recordingCaller("No drift found.");
	render(
		<HoboApp
			mcp={watcher}
			caller={caller}
			servedTools={["monitoring-releases", "drift"]}
			program={program}
		/>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Check drift" }));
	expect(calls).toEqual([]);
	expect(screen.getByRole("dialog", { name: "Check drift" })).toBeTruthy();
	const run = screen.getByRole("button", { name: "Run Check drift" });
	fireEvent.click(run);
	fireEvent.click(run);
	expect(await screen.findByText("No drift found.")).toBeTruthy();
	expect(calls).toEqual([
		{ server: "host:hobo-monitor", tool: "drift", input: { camp: "prod" } },
	]);
});

it("calls nothing when the person cancels", () => {
	const { caller, calls } = recordingCaller("No drift found.");
	render(
		<HoboApp
			mcp={watcher}
			caller={caller}
			servedTools={["monitoring-releases", "drift"]}
			program={program}
		/>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Check drift" }));
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(calls).toEqual([]);
});

it("leaves actions disabled when the page cannot call tools", () => {
	render(
		<HoboApp
			mcp={watcher}
			servedTools={["monitoring-releases", "drift"]}
			program={program}
		/>,
	);
	const button = screen.getByRole("button", { name: "Check drift" });
	expect(button.hasAttribute("disabled")).toBe(true);
});
