import { expect, it } from "vitest";

import { forwardedArgs } from "../src/forwarded-args.js";

const project = () => "/default";

it("keeps a project the owner gave, in either form, instead of adding the default", () => {
	expect(forwardedArgs("ci", ["up", "--project=/my/proj"], project)).toEqual([
		"ci",
		"up",
		"--project=/my/proj",
	]);
	expect(forwardedArgs("ci", ["up", "--project", "/my/proj"], project)).toEqual(
		["ci", "up", "--project", "/my/proj"],
	);
	expect(forwardedArgs("ci", ["up"], project)).toEqual([
		"ci",
		"up",
		"--project",
		"/default",
	]);
	expect(forwardedArgs("ci", ["route"], project)).toEqual(["ci", "route"]);
});
