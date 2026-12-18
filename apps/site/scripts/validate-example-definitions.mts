import { validateExampleDefinitions } from "../src/lib/examples/catalog.js";

const ids = await validateExampleDefinitions();
console.log(
	`Validated ${ids.length} public example definitions: ${ids.join(", ")}`,
);
