async function probe() {
	const opfs =
		"FileSystemSyncAccessHandle" in globalThis &&
		!!(await navigator.storage?.getDirectory?.().catch(() => undefined));
	const cache = await globalThis.caches?.keys().then(
		() => true,
		() => false,
	);
	const simd =
		!!globalThis.WebAssembly &&
		WebAssembly.validate(
			new Uint8Array([
				0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10,
				1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
			]),
		);
	self.postMessage({ opfs, cache, simd });
}
void probe().catch(() => self.postMessage({}));
