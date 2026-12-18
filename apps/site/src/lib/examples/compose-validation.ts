import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonTree,
} from "../json-inspect.js";

export function composeDocument(input: string) {
	const project = parseJsonTree(input);
	const keys: Set<string>[] = [];
	let depth = 0;
	let offset = 0;
	while (offset < input.length) {
		const token = input[offset++];
		if (token === "{" || token === "[") {
			if (++depth > 32)
				return {
					error: "Reduce the nesting in the Compose JSON export.",
				} as const;
			if (token === "{") keys.push(new Set());
		} else if (token === "}" || token === "]") {
			depth--;
			if (token === "}") keys.pop();
		} else if (token === '"') {
			const start = offset - 1;
			while (offset < input.length) {
				const character = input[offset++];
				if (character === "\\") offset++;
				else if (character === '"') break;
			}
			const end = offset;
			while (/\s/u.test(input[offset] ?? "")) offset++;
			if (input[offset] !== ":") continue;
			const name = parseJsonTree(input.slice(start, end));
			const current = keys.at(-1);
			if (!current || !isJsonString(name) || current.has(name))
				return {
					error: "Remove duplicate fields from the Compose JSON export.",
				} as const;
			current.add(name);
		}
	}
	return { project } as const;
}

export function validHostAddress(value: JsonValue) {
	if (!isJsonString(value)) return false;
	if (!value.includes(":")) {
		const octets = value.split(".");
		return (
			octets.length === 4 &&
			octets.every(
				(part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255,
			)
		);
	}
	if (value.length > 45 || !/^[0-9a-fA-F:.]+$/.test(value)) return false;
	try {
		return new URL(`http://[${value}]/`).hostname.startsWith("[");
	} catch {
		return false;
	}
}

export function metadata(value: JsonValue | undefined) {
	if (value === undefined) return true;
	if (isJsonArray(value)) return value.every(isJsonString);
	return (
		isJsonObject(value) &&
		Object.values(value).every(
			(item) =>
				item === null ||
				isJsonString(item) ||
				isJsonBoolean(item) ||
				(isJsonNumber(item) && Number.isFinite(item)),
		)
	);
}

export function text(value: JsonValue | undefined) {
	return isJsonString(value) && value.trim().length > 0;
}

function healthcheck(value: JsonValue | undefined) {
	if (value === undefined) return true;
	if (!isJsonObject(value)) return false;
	return Object.entries(value).every(([key, item]) => {
		switch (key) {
			case "disable":
				return isJsonBoolean(item);
			case "retries":
				return isJsonNumber(item) && Number.isSafeInteger(item) && item >= 0;
			case "test":
				if (isJsonString(item)) return text(item);
				if (!isJsonArray(item) || !item.every(isJsonString)) return false;
				if (item[0] === "NONE") return item.length === 1;
				return (item[0] === "CMD" || item[0] === "CMD-SHELL") && text(item[1]);
			case "interval":
			case "timeout":
			case "start_interval":
			case "start_period":
				return text(item);
			default:
				return false;
		}
	});
}

export function supportedServiceOptions(service: JsonObject) {
	return (
		[
			service.restart,
			service.container_name,
			service.hostname,
			service.working_dir,
			service.user,
		].every((value) => value === undefined || text(value)) &&
		[service.command, service.entrypoint].every(
			(value) =>
				value === undefined ||
				value === null ||
				isJsonString(value) ||
				(isJsonArray(value) && value.every(isJsonString)),
		) &&
		metadata(service.environment) &&
		metadata(service.labels) &&
		healthcheck(service.healthcheck)
	);
}
