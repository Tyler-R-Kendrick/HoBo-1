export function guideElement<K extends keyof HTMLElementTagNameMap>(
	root: ParentNode,
	selector: K,
): HTMLElementTagNameMap[K];
export function guideElement<T extends Element = HTMLElement>(
	root: ParentNode,
	selector: string,
): T;
export function guideElement(root: ParentNode, selector: string) {
	const element = root.querySelector(selector);
	if (!element) throw new Error(`Missing example control ${selector}`);
	return element;
}
