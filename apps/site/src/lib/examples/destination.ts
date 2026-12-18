import { guideElement } from "./guide-element.js";

export function destinationDialog(root: HTMLElement) {
	const dialog = guideElement<HTMLDialogElement>(root, "[data-destination]");
	const get = (s: string) => guideElement<HTMLElement>(dialog, s);
	const save = get("[data-save]");
	for (const close of dialog.querySelectorAll<HTMLButtonElement>(
		"[data-close]",
	))
		close.onclick = () => dialog.close();
	const secret = guideElement<HTMLInputElement>(dialog, "[name=sandbox-key]");
	function clear() {
		secret.value = "";
		save.onclick = null;
	}
	dialog.addEventListener("close", () => {
		if (!dialog.open) clear();
	});
	return {
		get,
		secret,
		open(
			kind: "box" | "runner" | "setup",
			name: string,
			detail: string,
			apply: () => boolean,
		) {
			get("[data-box-fields]").hidden = kind !== "box";
			get("[data-runner-fields]").hidden = kind !== "runner";
			get("[data-setup-slot]").hidden = kind !== "setup";
			get("#destination-name").textContent = name;
			get("[data-description]").textContent = detail;
			save.textContent = kind === "setup" ? "Done" : "Save changes";
			get("footer [data-close]").hidden = kind === "setup";
			save.onclick = () => {
				if (apply() === false) return;
				clear();
				dialog.close();
			};
			dialog.showModal();
			get(".policy-body").scrollTop = 0;
		},
	};
}
export type DestinationDialog = ReturnType<typeof destinationDialog>;
