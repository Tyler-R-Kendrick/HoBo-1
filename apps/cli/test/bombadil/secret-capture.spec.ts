import {
	actions,
	always,
	eventually,
	extract,
	weighted,
} from "@antithesishq/bombadil";
import { registerCustomAction } from "@antithesishq/bombadil/browser";
import {
	clicks,
	inputs,
	navigation,
	reload,
	waitOnce,
} from "@antithesishq/bombadil/browser/defaults/actions";

export {
	noConsoleErrors,
	noUncaughtExceptions,
	noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

const PASTED = "aG9iby1ib21iYWRpbC1zeW50aGV0aWMtc2Vzc2lvbg==";

const pasteAndSubmit = registerCustomAction(
	"pasteAndSubmit",
	async (document: Document) => {
		const field = document.getElementById("capture-line");
		const form = document.getElementById("capture-form");
		if (!(field instanceof HTMLInputElement) || form === null || form.hidden)
			return;
		field.value = PASTED;
		form.dispatchEvent(new Event("submit", { cancelable: true }));
	},
);

export const owner = weighted([
	[3, clicks],
	[3, inputs],
	[2, actions(() => [pasteAndSubmit()])],
	[1, navigation],
	[1, reload],
	[1, waitOnce],
]);

const page = extract((state: { document: Document; window: Window }) => {
	const document = state.document;
	const line = document.getElementById("capture-line");
	const multi = document.getElementById("capture-multi");
	const typed = [line, multi]
		.map((field) =>
			field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
				? field.value
				: "",
		)
		.filter((value) => value !== "");
	const done = document.getElementById("capture-done");
	const submit = document.getElementById("capture-submit");
	const shown: string[] = [];
	if (document.body !== null) {
		const walker = document.createTreeWalker(
			document.body,
			NodeFilter.SHOW_TEXT,
		);
		for (let node = walker.nextNode(); node !== null; node = walker.nextNode())
			if (node.parentElement?.checkVisibility())
				shown.push(node.textContent ?? "");
	}
	return {
		onPage: document.getElementById("capture-form") !== null,
		search: state.window.location.search,
		lineType: line?.getAttribute("type") ?? "",
		text: shown.join("\n"),
		typed,
		done: done !== null && !done.hidden,
		formShown: document.getElementById("capture-form")?.hidden === false,
		caption: document.getElementById("capture-caption")?.textContent ?? "",
		busy: submit instanceof HTMLButtonElement && submit.disabled,
	};
});

export const token_stays_in_the_fragment = always(
	() => !page.current.onPage || page.current.search === "",
);

export const the_value_is_never_shown = always(
	() =>
		!page.current.onPage ||
		(page.current.lineType === "password" &&
			!page.current.text.includes(PASTED) &&
			page.current.typed.every((value) => !page.current.text.includes(value))),
);

export const stored_closes_the_form = always(
	() =>
		!page.current.done ||
		(!page.current.formShown && page.current.typed.length === 0),
);

export const a_submit_always_ends = always(() =>
	page.current.busy
		? eventually(() => !page.current.busy).within(5, "seconds")
		: true,
);

export const a_hand_over_never_claims_a_store = always(
	() =>
		!page.current.onPage ||
		!page.current.caption.includes("hand-over") ||
		!/secret store|Store it/u.test(page.current.text),
);
