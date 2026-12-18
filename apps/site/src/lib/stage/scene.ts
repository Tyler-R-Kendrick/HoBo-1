export function $<T extends Element = HTMLElement>(
	selector: string,
	parent: ParentNode = document,
): T {
	const node = parent.querySelector<T>(selector);
	if (!node) throw new Error(`Missing trail element ${selector}`);
	return node;
}
export const all = <T extends Element = HTMLElement>(selector: string) =>
	Array.from(document.querySelectorAll<T>(selector));
export const narrow = matchMedia(
	"(max-aspect-ratio: 1/1), (max-width: 760px) and (min-height: 540px)",
);
export const modal = $<HTMLDialogElement>("#dialog");
