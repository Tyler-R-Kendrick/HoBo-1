import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

function collectSkillFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const results: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) results.push(...collectSkillFiles(path));
		else if (entry.isFile()) results.push(path);
	}
	return results.sort();
}

export function skillContentHash(
	skillDir: string,
	extraPaths: readonly string[] = [],
): string {
	const digest = createHash("sha256");
	for (const file of collectSkillFiles(skillDir)) {
		digest.update(file);
		digest.update("\0");
		digest.update(readFileSync(file));
		digest.update("\0");
	}
	for (const extra of [...extraPaths].sort()) {
		if (!existsSync(extra)) continue;
		digest.update(extra);
		digest.update("\0");
		digest.update(readFileSync(extra));
		digest.update("\0");
	}
	return digest.digest("hex");
}

export function cacheMarkerPath(cacheDir: string, skillName: string): string {
	return join(cacheDir, `${skillName}.sha256`);
}

export function isSkillCached(
	cacheDir: string,
	skillName: string,
	expectedHash: string,
): boolean {
	const marker = cacheMarkerPath(cacheDir, skillName);
	if (!existsSync(marker)) return false;
	return readFileSync(marker, "utf8").trim() === expectedHash;
}

export function recordSkillCached(
	cacheDir: string,
	skillName: string,
	hash: string,
): void {
	mkdirSync(cacheDir, { recursive: true });
	writeFileSync(cacheMarkerPath(cacheDir, skillName), `${hash}\n`, "utf8");
}

function main(argv: readonly string[]): void {
	const mode = argv[0];
	const cacheDir = argv[1] ?? "";
	const skillDir = argv[2] ?? "";
	const skillName = skillDir.split("/").filter(Boolean).pop() ?? "";
	if (!cacheDir || !skillDir || !skillName) {
		process.exitCode = 2;
		return;
	}
	const hash = skillContentHash(skillDir);
	if (mode === "--check") {
		process.exitCode = isSkillCached(cacheDir, skillName, hash) ? 0 : 1;
		return;
	}
	if (mode === "--record") {
		recordSkillCached(cacheDir, skillName, hash);
		return;
	}
	process.exitCode = 2;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	main(process.argv.slice(2));
}
