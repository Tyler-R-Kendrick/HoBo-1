import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { deriveOwnerSignInCacheKey, scopeForOwnerProject } from "@hobo/ci";
import type { BitwardenBinding } from "@hobo/relay/preflight";
import { z } from "zod";

export function privateDirectory(dir: string, mode: number) {
	const s = lstatSync(dir);
	if (
		!s.isDirectory() ||
		s.uid !== process.getuid?.() ||
		realpathSync(dir) !== dir ||
		(s.mode & 0o7777) !== mode
	)
		throw Error("Unsafe owner directory");
}

const receipt = z.strictObject({
	id: z.string().regex(/^dpl_[A-Za-z0-9]{1,100}$/u),
	mac: z.string().regex(/^[0-9a-f]{64}$/u),
});
export function ownerGrant(
	directory: string,
	project: string,
	binding: BitwardenBinding,
) {
	privateDirectory(directory, 0o700);
	const file = join(directory, "production.json");
	const scope = scopeForOwnerProject("ci", realpathSync(project));
	const tag = (id: string, profile: string) => {
		const key = deriveOwnerSignInCacheKey(scope);
		try {
			return createHmac("sha256", key)
				.update(
					JSON.stringify([
						"hobo.owner.production.v1",
						scope,
						binding,
						profile,
						id,
					]),
				)
				.digest();
		} finally {
			key.fill(0);
		}
	};
	return {
		read(profile: string) {
			if (!existsSync(file)) return;
			const s = lstatSync(file);
			if (
				!s.isFile() ||
				s.uid !== process.getuid?.() ||
				s.mode & 0o077 ||
				s.size > 1024
			)
				throw Error("Unsafe grant receipt");
			const row = receipt.parse(JSON.parse(readFileSync(file, "utf8")));
			if (!timingSafeEqual(tag(row.id, profile), Buffer.from(row.mac, "hex")))
				throw Error("Stale grant receipt");
			return row.id;
		},
		save(id: string, profile: string) {
			const row = receipt.parse({ id, mac: tag(id, profile).toString("hex") });
			const temp = join(directory, randomUUID());
			try {
				writeFileSync(temp, JSON.stringify(row), {
					mode: 0o600,
					flag: "wx",
					flush: true,
				});
				const fd = openSync(directory, "r");
				try {
					renameSync(temp, file);
					try {
						fsyncSync(fd);
					} catch (error) {
						rmSync(file, { force: true });
						throw error;
					}
				} finally {
					closeSync(fd);
				}
			} finally {
				rmSync(temp, { force: true });
			}
		},
	};
}
