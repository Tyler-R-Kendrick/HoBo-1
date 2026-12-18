import { describe, expect, it } from "vitest";
import { previewFixture } from "./support/preview-release-fixture.js";

describe("reviewed private previews", () => {
	it("keeps only the approved current head visible on reordered sync, close and reopen", async ({
		onTestFinished,
	}) => {
		const f = await previewFixture();
		onTestFinished(f.close);
		const open = f.event("opened");
		const first = await open();
		expect(first.status).toBe(200);
		const url = String(first.data.url);
		expect(first.data).toMatchObject({
			branch: "fix/preview",
			revision: "a".repeat(40),
			health: "healthy",
			state: "ready",
		});
		expect(await f.asset(url)).toEqual({ status: 200, text: "private page" });
		f.state.pull.head = { ...f.state.pull.head, revision: "b".repeat(40) };
		const next = await f.event("synchronize")();
		expect(next.status).toBe(200);
		expect(next.data.url).not.toBe(url);
		expect((await f.asset(url)).status).not.toBe(200);
		expect((await open()).status).not.toBe(200);
		expect(await f.count("hosting.PreviewRetired")).toBe(1);
		f.state.pull.open = false;
		const closed = f.event("closed");
		expect((await closed()).data.state).toBe("closed");
		f.state.pull.open = true;
		f.state.pull.head = { ...f.state.pull.head, cycle: 1 };
		const reopened = await f.event("reopened")();
		expect(reopened.data.state).toBe("ready");
		expect(reopened.data.url).not.toBe(next.data.url);
		expect((await closed()).status).not.toBe(200);
		expect((await f.asset(String(reopened.data.url))).status).toBe(200);
	});
	it("adopts only the reviewed existing ID, with no file uploads or foreign cleanup", async ({
		onTestFinished,
	}) => {
		const f = await previewFixture(true);
		onTestFinished(f.close);
		const event = f.event("opened");
		f.state.foreign = true;
		expect((await event()).status).toBe(409);
		f.state.foreign = false;
		const ready = await event();
		expect(ready.data.state).toBe("ready");
		expect(ready.data.receipt).toMatch(/^sha256:/u);
		f.state.readable = false;
		expect((await event()).data.url).toBeUndefined();
		f.state.now += 60001;
		expect((await f.sweep())[0]?.state).toBe("closed");
		expect(await f.count("hosting.PreviewAllocated")).toBe(0);
		expect(await f.count("hosting.PreviewRetired")).toBe(0);
		expect(f.state.staged).toBe(0);
	});
	it("verifies the signed event and denies missing authority, cross-scope access and build-only material", async ({
		onTestFinished,
	}) => {
		const f = await previewFixture();
		onTestFinished(f.close);
		const event = f.event("opened");
		expect((await event(true)).status).toBe(403);
		for (const patch of [
			{ badSecret: true },
			{ permitted: false },
			{ available: false },
			{ unsafe: true },
			{ exists: false },
		]) {
			const before = { ...f.state };
			Object.assign(f.state, patch);
			expect((await event()).data.url).toBeUndefined();
			Object.assign(f.state, before);
		}
		f.state.now += 4000000;
		expect((await event()).status).toBe(403);
		expect((await f.event("opened")()).status).toBe(409);
		expect(await f.count("hosting.PreviewAllocated")).toBe(0);
	});
	it("reopens the journal after lost creation and retirement acknowledgments without duplicating a resource", async ({
		onTestFinished,
	}) => {
		const f = await previewFixture();
		onTestFinished(f.close);
		const event = f.event("opened");
		f.state.lose = "hosting.PreviewAllocated";
		expect((await event()).status).toBe(409);
		await f.reopen();
		const ready = await event();
		expect(ready.data.state).toBe("ready");
		const url = String(ready.data.url);
		expect(await f.count("hosting.PreviewAllocated")).toBe(1);
		f.state.readable = false;
		expect((await f.asset(url)).status).not.toBe(200);
		f.state.readable = true;
		f.state.now += 60001;
		f.state.lose = "hosting.PreviewRetired";
		await f.sweep();
		await f.reopen();
		await f.sweep();
		expect(await f.sweep()).toEqual([]);
		expect((await f.asset(url)).status).not.toBe(200);
		expect(await f.count("hosting.PreviewRetired")).toBe(1);
	});
});
