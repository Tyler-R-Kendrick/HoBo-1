import { guideElement } from "../guide-element.js";
import { memory } from "./memory.js";
import { parseTasks, type Task } from "./tasks.js";

function encode(bytes: Uint8Array) {
	let text = "";
	for (const value of bytes) text += String.fromCharCode(value);
	return btoa(text)
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

export async function seal(input: Task[]) {
	const key = await crypto.subtle.generateKey(
		{ name: "AES-GCM", length: 256 },
		true,
		["encrypt"],
	);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const bytes = new TextEncoder().encode(JSON.stringify(parseTasks(input)));
	const encrypted = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv },
		key,
		bytes,
	);
	return {
		key: encode(new Uint8Array(await crypto.subtle.exportKey("raw", key))),
		snapshot: encode(iv) + "." + encode(new Uint8Array(encrypted)),
	};
}

export function transfer(
	root: HTMLElement,
	base: string,
	temporary: () => Task[],
) {
	const checkbox = guideElement<HTMLInputElement>(root, "[name=include-tasks]");
	const file = guideElement<HTMLInputElement>(root, "[name=task-file]");
	const save = guideElement<HTMLButtonElement>(root, "[data-export-tasks]");
	async function current() {
		const staged = temporary();
		if (staged.length) return staged;
		return memory(base).open();
	}
	async function read() {
		const source = file.files?.[0];
		if (!source) return current();
		if (source.size > 200000)
			throw new Error("Choose a HoBo task file under 200 KB.");
		try {
			return parseTasks(JSON.parse(await source.text()));
		} catch {
			throw new Error("Choose a valid HoBo task file.");
		}
	}
	file.addEventListener("change", () => {
		checkbox.checked = Boolean(file.files?.length);
	});
	save.onclick = async () => {
		try {
			const list = await current();
			if (!list.length) throw new Error("Add a task in this browser first.");
			const a = document.createElement("a");
			a.href = URL.createObjectURL(
				new Blob([JSON.stringify(list)], { type: "application/json" }),
			);
			a.download = "HoBo-tasks.json";
			a.click();
			setTimeout(() => URL.revokeObjectURL(a.href), 5000);
			save.textContent = list.length + " saved · Download again";
		} catch (error) {
			save.textContent =
				error instanceof Error ? error.message : "Could not save tasks.";
		}
	};
	return async () => {
		if (!checkbox.checked) return;
		const tasks = await read();
		if (!tasks.length)
			throw new Error("Choose your task file or uncheck “Include my tasks”.");
		return tasks;
	};
}
