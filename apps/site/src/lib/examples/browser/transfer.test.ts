import { expect, it } from "vitest";
import { todoPage } from "../live/todo.js";
import { seal } from "./transfer.js";

it("publishes only authenticated ciphertext and uses a different key for each copy", async () => {
	const tasks = [{ text: "private list entry", completed: true }];
	const a = await seal(tasks),
		b = await seal(tasks);
	const html = todoPage("abc", a.snapshot);
	expect(html).not.toContain(a.key);
	expect(html).not.toContain("private list entry");
	expect(b.key).not.toEqual(a.key);
	const [nonce, data] = a.snapshot.split(".");
	if (!nonce || !data) throw Error("Expected a sealed list.");
	const restore = async (raw: string) =>
		crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: Buffer.from(nonce, "base64url") },
			await crypto.subtle.importKey(
				"raw",
				Buffer.from(raw, "base64url"),
				"AES-GCM",
				false,
				["decrypt"],
			),
			Buffer.from(data, "base64url"),
		);
	expect(JSON.parse(new TextDecoder().decode(await restore(a.key)))).toEqual(
		tasks,
	);
	await expect(restore(b.key)).rejects.toThrow();
	expect(() => todoPage("abc", "</script>")).toThrow();
});
