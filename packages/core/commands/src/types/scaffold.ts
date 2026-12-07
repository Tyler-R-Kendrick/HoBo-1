import { isJsonString } from "@hobo/core/json";
import {
	CLI_STARTER_IDS,
	type CliStarterId,
	isCliStarterId,
	resolveCliStarterId,
} from "@hobo/patterns";
import { UsageError } from "../shell/errors.js";

export { CLI_STARTER_IDS as VALID_TEMPLATES };

const RESERVED_WINDOWS_NAMES = new Set([
	"CON",
	"PRN",
	"AUX",
	"NUL",
	"COM1",
	"COM2",
	"COM3",
	"COM4",
	"COM5",
	"COM6",
	"COM7",
	"COM8",
	"COM9",
	"LPT1",
	"LPT2",
	"LPT3",
	"LPT4",
	"LPT5",
	"LPT6",
	"LPT7",
	"LPT8",
	"LPT9",
]);

export type ProjectName = string & { readonly __brand: "ProjectName" };

export function parseProjectName(raw: string): ProjectName {
	if (!isJsonString(raw) || raw.trim() === "") {
		throw new UsageError(
			"Invalid project name: project name cannot be empty.",
			["Provide a single directory name, for example `hobo new my-app`."],
		);
	}
	if (raw !== raw.trim()) {
		throw new UsageError(
			`Invalid project name "${raw}": leading and trailing spaces are not allowed.`,
			["Remove leading or trailing spaces from the project name."],
		);
	}
	if (raw === "." || raw === ".." || raw.includes("..")) {
		throw new UsageError(
			`Invalid project name "${raw}": parent directory traversal is not allowed.`,
			["Use a simple directory name without `..` segments."],
		);
	}
	if (/[\\/:*?"<>|]/.test(raw)) {
		throw new UsageError(
			`Invalid project name "${raw}": path separators and reserved characters are not allowed.`,
			["Use letters, numbers, hyphens, and underscores only."],
		);
	}
	const base = raw.replace(/\..*$/, "").toUpperCase();
	if (RESERVED_WINDOWS_NAMES.has(base)) {
		throw new UsageError(
			`Invalid project name "${raw}": reserved device names are not allowed.`,
			["Pick a name that is not a reserved Windows device name."],
		);
	}
	return raw as ProjectName;
}

export function parseTemplateId(raw: string): CliStarterId {
	if (isCliStarterId(raw)) return raw;
	throw new UsageError(`Unknown starter ID "${raw}".`, [
		`Use one of: ${CLI_STARTER_IDS.join(", ")}.`,
	]);
}

export function parseStarterSelector(raw: string): CliStarterId {
	const id = resolveCliStarterId(raw);
	if (id) return id;
	throw new UsageError(`Unknown or ambiguous starter "${raw}".`, [
		`Use one of: ${CLI_STARTER_IDS.join(", ")}.`,
	]);
}

// domain-view:
export interface ScaffoldRequest {
	readonly name: ProjectName;
	readonly template: CliStarterId;
	readonly force: boolean;
}

// domain-view:
export interface ScaffoldResult {
	readonly projectDir: string;
	readonly name: ProjectName;
	readonly template: CliStarterId;
	readonly createdFiles: readonly string[];
	readonly offline: true;
	readonly nextSteps: readonly string[];
}
