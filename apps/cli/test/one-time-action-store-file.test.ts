import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	PutOneTimeActionInput,
	RedeemOneTimeActionInput,
} from "@hobo/claims";
import { afterEach, describe, expect, it } from "vitest";

import { createFileOneTimeActionStore } from "../src/one-time-action-store-file.js";

const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0))
		rmSync(home, { recursive: true, force: true });
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-ota-"));
	homes.push(dir);
	return dir;
}

const SECRET = "the-bearer-value-nobody-should-log";
const FUTURE = 4_000_000_000_000;

function action(
	over: Partial<PutOneTimeActionInput> = {},
): PutOneTimeActionInput {
	return {
		id: "act-1",
		value: SECRET,
		tenantId: "tenant-a",
		projectId: "project-a",
		sessionId: "session-a",
		audience: "claim",
		expiresAt: FUTURE,
		singleUse: true,
		...over,
	};
}

function redemption(
	over: Partial<RedeemOneTimeActionInput> = {},
): RedeemOneTimeActionInput {
	return {
		id: "act-1",
		tenantId: "tenant-a",
		projectId: "project-a",
		sessionId: "session-a",
		audience: "claim",
		now: 1_000,
		...over,
	};
}

async function refusal(run: () => Promise<object>): Promise<string> {
	try {
		await run();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "no-refusal";
}

describe("sealing and redeeming", () => {
	it("returns the value it sealed", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		expect((await store.redeem(redemption())).value).toBe(SECRET);
	});

	it("hands back a reference without the value", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		const ref = await store.put(action());
		expect(ref).toEqual({ id: "act-1", audience: "claim", expiresAt: FUTURE });
		expect(JSON.stringify(ref)).not.toContain(SECRET);
	});

	it("does not leave the plaintext on disk", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action());
		const actions = join(dir, "claims/actions");
		for (const entry of readdirSync(actions)) {
			expect(readFileSync(join(actions, entry), "utf8")).not.toContain(SECRET);
		}
	});

	it("leaves no temporary file behind", async () => {
		const dir = home();
		await createFileOneTimeActionStore({ home: dir }).put(action());
		expect(
			readdirSync(join(dir, "claims/actions")).filter((n) =>
				n.endsWith(".tmp"),
			),
		).toEqual([]);
	});

	it("refuses an action with no positive expiry", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		expect(await refusal(() => store.put(action({ expiresAt: 0 })))).toMatch(
			/positive expiry/u,
		);
		expect(await refusal(() => store.put(action({ expiresAt: -1 })))).toMatch(
			/positive expiry/u,
		);
	});
});

describe("refusing to be an oracle", () => {
	it("gives the same answer for an unknown id and a mismatched session", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		const unknown = await refusal(() =>
			store.redeem(redemption({ id: "act-does-not-exist" })),
		);
		const mismatched = await refusal(() =>
			store.redeem(redemption({ sessionId: "session-b" })),
		);
		expect(unknown).toBe(mismatched);
		expect(unknown).toMatch(/not redeemable/u);
	});

	it("answers identically for every mismatched field", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		const answers = new Set<string>();
		for (const field of [
			{ tenantId: "other" },
			{ projectId: "other" },
			{ sessionId: "other" },
			{ audience: "other" },
		]) {
			answers.add(await refusal(() => store.redeem(redemption(field))));
		}
		expect(answers.size).toBe(1);
	});

	it("does not consume the action when it denies", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		await refusal(() => store.redeem(redemption({ audience: "other" })));
		expect((await store.redeem(redemption())).value).toBe(SECRET);
	});

	it("denies another session's redeemed or expired action without saying which", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action({ id: "used" }));
		await store.redeem(redemption({ id: "used" }));
		await store.put(action({ id: "late", expiresAt: 5_000 }));
		for (const id of ["used", "late"])
			expect(
				await refusal(() =>
					store.redeem(redemption({ id, sessionId: "session-b", now: 6_000 })),
				),
			).toMatch(/not redeemable/u);
		expect(readdirSync(join(dir, "claims/actions"))).toContain("late.json");
	});

	it("refuses an id shaped like a path rather than resolving it", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		for (const id of ["../escape", "a/b", "", ".hidden", "x".repeat(200)]) {
			expect(await refusal(() => store.redeem(redemption({ id })))).toMatch(
				/opaque token, not a path/u,
			);
		}
	});
});

describe("single use", () => {
	it("refuses the second redemption as a replay, not a denial", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		await store.redeem(redemption());
		expect(await refusal(() => store.redeem(redemption()))).toMatch(
			/already redeemed/u,
		);
	});

	it("records the replay attempt in the audit", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		await store.redeem(redemption());
		await refusal(() => store.redeem(redemption()));
		expect(store.audit().map((entry) => entry.outcome)).toContain("replayed");
	});

	it("allows repeated redemption when the action is not single use", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action({ singleUse: false }));
		expect((await store.redeem(redemption())).value).toBe(SECRET);
		expect((await store.redeem(redemption())).value).toBe(SECRET);
	});
});

describe("expiry", () => {
	it("refuses an action past its expiry with a distinct code", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action({ expiresAt: 5_000 }));
		expect(
			await refusal(() => store.redeem(redemption({ now: 5_000 }))),
		).toMatch(/expired/u);
	});

	it("removes the expired record rather than leaving it readable", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action({ expiresAt: 5_000 }));
		await refusal(() => store.redeem(redemption({ now: 6_000 })));
		expect(readdirSync(join(dir, "claims/actions"))).toEqual([]);
	});

	it("sweeps only the actions that are past due", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action({ id: "old", expiresAt: 1_000 }));
		await store.put(action({ id: "new", expiresAt: FUTURE }));
		expect(await store.expire(2_000)).toBe(1);
		expect((await store.redeem(redemption({ id: "new" }))).value).toBe(SECRET);
	});

	it("reports zero when nothing is due", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		expect(await store.expire(2_000)).toBe(0);
	});
});

describe("revocation", () => {
	it("makes a live action unredeemable", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		await store.revoke("act-1");
		expect(await refusal(() => store.redeem(redemption()))).toMatch(
			/not redeemable/u,
		);
	});

	it("clears the redeemed marker too, so the id can be reused", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		await store.redeem(redemption());
		await store.revoke("act-1");
		await store.put(action());
		expect((await store.redeem(redemption())).value).toBe(SECRET);
	});

	it("is quiet about an id that was never stored", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await expect(store.revoke("never-stored")).resolves.toBeUndefined();
	});
});

describe("the audit trail", () => {
	it("never records the bearer value", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		await store.redeem(redemption());
		await refusal(() => store.redeem(redemption()));
		await refusal(() => store.redeem(redemption({ id: "other-id" })));
		expect(JSON.stringify(store.audit())).not.toContain(SECRET);
	});

	it("records an outcome for each step", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		await store.redeem(redemption());
		expect(store.audit().map((entry) => entry.outcome)).toEqual([
			"stored",
			"redeemed",
		]);
	});

	it("hands back a copy rather than the live log", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action());
		expect(store.audit()).not.toBe(store.audit());
	});
});

describe("the sealing key", () => {
	it("refuses to switch away from an existing local key", async () => {
		const dir = home();
		const original = createFileOneTimeActionStore({ home: dir });
		await original.put(action());
		expect(() =>
			createFileOneTimeActionStore({
				home: dir,
				key: Buffer.alloc(32, 7).toString("base64"),
			}),
		).toThrow(/key.*does not match/i);
		expect((await original.redeem(redemption())).value).toBe(SECRET);
	});

	it("does not consume an action when the supplied key cannot decrypt it", async () => {
		const dir = home();
		const original = createFileOneTimeActionStore({
			home: dir,
			key: Buffer.alloc(32, 1).toString("base64"),
		});
		await original.put(action());
		const wrong = createFileOneTimeActionStore({
			home: dir,
			key: Buffer.alloc(32, 2).toString("base64"),
		});
		await expect(wrong.redeem(redemption())).rejects.toThrow();
		expect((await original.redeem(redemption())).value).toBe(SECRET);
	});

	it("survives the process that created it", async () => {
		const dir = home();
		await createFileOneTimeActionStore({ home: dir }).put(action());
		const second = createFileOneTimeActionStore({ home: dir });
		expect((await second.redeem(redemption())).value).toBe(SECRET);
	});

	it("is not regenerated when one already exists", async () => {
		const dir = home();
		createFileOneTimeActionStore({ home: dir });
		const before = readFileSync(join(dir, "claims/action-key"), "utf8");
		createFileOneTimeActionStore({ home: dir });
		expect(readFileSync(join(dir, "claims/action-key"), "utf8")).toBe(before);
	});

	it("is owner-only on disk", async () => {
		const dir = home();
		createFileOneTimeActionStore({ home: dir });
		expect(statSync(join(dir, "claims/action-key")).mode & 0o077).toBe(0);
	});

	it("refuses a malformed key rather than replacing it", async () => {
		const dir = home();
		mkdirSync(join(dir, "claims"), { recursive: true });
		writeFileSync(join(dir, "claims/action-key"), "dG9vLXNob3J0");
		expect(
			await refusal(async () => createFileOneTimeActionStore({ home: dir })),
		).toMatch(/malformed/u);
		expect(existsSync(join(dir, "claims/action-key"))).toBe(true);
	});
});
