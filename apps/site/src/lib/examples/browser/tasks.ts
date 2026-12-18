import {
	type Inspectable,
	isJsonArray,
	isJsonBoolean,
	isJsonObject,
	isJsonString,
} from "../../json-inspect.js";
export type Task = { text: string; completed: boolean };
export function parseTasks(input: Inspectable): Task[] {
	if (!isJsonArray(input) || input.length > 200)
		throw new Error("A demo list can have up to 200 tasks.");
	return input.map((item) => {
		if (
			!isJsonObject(item) ||
			!isJsonString(item.text) ||
			!item.text.trim() ||
			item.text.length > 160 ||
			!isJsonBoolean(item.completed)
		)
			throw new Error("Check each task is 1–160 characters.");
		return { text: item.text, completed: item.completed };
	});
}
