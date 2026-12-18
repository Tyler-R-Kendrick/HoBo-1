import { expect, it } from "vitest";

import { forwardedArgs } from "../src/forwarded-args.js";

const project = () => "/default";

it("keeps a project the owner gave, in either form, instead of adding the default", () => {
	expect(forwardedArgs("cd", ["up", "--project=/my/proj"], project)).toEqual([
		"cd",
		"up",
		"--project=/my/proj",
	]);
	expect(forwardedArgs("cd", ["up", "--project", "/my/proj"], project)).toEqual(
		["cd", "up", "--project", "/my/proj"],
	);
	expect(forwardedArgs("cd", ["up"], project)).toEqual([
		"cd",
		"up",
		"--project",
		"/default",
	]);
	expect(forwardedArgs("cd", ["route"], project)).toEqual(["cd", "route"]);
});
