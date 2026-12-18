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

export function starterNameIssue(raw: string) {
	// oxlint-disable-next-line anti-slop/no-runtime-typeof
	if (typeof raw !== "string" || raw.trim() === "") return "empty";
	if (raw !== raw.trim()) return "whitespace";
	if (raw.includes("..") || raw === ".") return "traversal";
	if (/[\\/:*?"<>|]/.test(raw)) return "characters";
	if (RESERVED_WINDOWS_NAMES.has(raw.replace(/\..*$/, "").toUpperCase()))
		return "device";
	return undefined;
}
