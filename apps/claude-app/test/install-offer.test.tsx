// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { type AppInstaller, InstallOffer } from "../src/index.js";

afterEach(cleanup);

it("offers to install the app and asks Claude only on a click", async () => {
	const request = vi.fn(async () => "installed" as const);
	const installer: AppInstaller = {
		state: async () => "available",
		request,
	};
	render(<InstallOffer installer={installer} />);
	const button = await screen.findByRole("button", {
		name: "Install app",
	});
	expect(request).not.toHaveBeenCalled();
	fireEvent.click(button);
	expect(
		await screen.findByText(
			"HoBo is installing as an app. Open it from your apps.",
		),
	).toBeTruthy();
	expect(request).toHaveBeenCalledTimes(1);
});

it("opens the installed app", async () => {
	const open = vi.fn(async () => "opened" as const);
	const installer: AppInstaller = {
		state: async () => "installed",
		request: async () => "installed",
		open,
	};
	render(<InstallOffer installer={installer} />);
	fireEvent.click(await screen.findByRole("button", { name: "Open app" }));
	await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
});

it("shows nothing where Claude cannot install apps", async () => {
	const state = vi.fn(async () => "unavailable" as const);
	render(<InstallOffer installer={{ state, request: async () => "failed" }} />);
	await vi.waitFor(() => expect(state).toHaveBeenCalled());
	expect(screen.queryByRole("button")).toBeNull();
});

it("drops the install button once Claude installs the app", async () => {
	const installer: AppInstaller = {
		state: async () => "available",
		request: async () => "installed",
	};
	render(<InstallOffer installer={installer} />);
	fireEvent.click(await screen.findByRole("button", { name: "Install app" }));
	await screen.findByText(
		"HoBo is installing as an app. Open it from your apps.",
	);
	expect(screen.queryByRole("button")).toBeNull();
});
