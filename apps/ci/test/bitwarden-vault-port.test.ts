import { expect, it } from "vitest";

import { oldestNoteFirst } from "../src/bitwarden-vault-port.js";

it("orders notes the same whatever order the server lists them in, even with an unreadable date", () => {
	const notes = [
		{ id: "c", creationDate: "2026-11-16T12:00:01Z" },
		{ id: "b", creationDate: "not a date" },
		{ id: "a", creationDate: "2026-11-16T12:00:02Z" },
	];
	const orders = [
		[0, 1, 2],
		[0, 2, 1],
		[1, 0, 2],
		[1, 2, 0],
		[2, 0, 1],
		[2, 1, 0],
	].map((order) =>
		order
			.map((at) => notes[at] ?? notes[0])
			.sort(oldestNoteFirst)
			.map((note) => note.id),
	);
	for (const order of orders) expect(order).toEqual(["c", "a", "b"]);
});
