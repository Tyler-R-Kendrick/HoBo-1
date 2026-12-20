import { statSync } from "node:fs";
import { dirname } from "node:path";

function identity(path: string): string | null {
	try {
		const { dev, ino } = statSync(path, { bigint: true });
		return `${dev}:${ino}`;
	} catch {
		return null;
	}
}

export function sameFile(left: string, right: string): boolean {
	const one = identity(left);
	return one !== null && one === identity(right);
}

export function inside(path: string, dir: string): boolean {
	const target = identity(dir);
	if (target === null) return false;
	for (let at = path; ; at = dirname(at)) {
		if (identity(at) === target) return true;
		if (dirname(at) === at) return false;
	}
}
