import boundary from "../contracts/boundary.pact.json" with { type: "json" };

const [scenario] = boundary.interactions;
if (!scenario || boundary.interactions.length !== 1)
	throw new Error(
		"Expected one " + boundary.provider.name + " contract scenario",
	);
export const contract = scenario;
