/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
const apply = Reflect.apply;
const typedBuffer = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype),
	"buffer",
)?.get;
const sharedLength =
	typeof SharedArrayBuffer === "undefined"
		? undefined
		: Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength")
				?.get;
export function unsharedBytes(value: unknown): value is Uint8Array {
	if (
		!ArrayBuffer.isView(value) ||
		!(value instanceof Uint8Array) ||
		!typedBuffer
	)
		return false;
	try {
		const buffer = apply(typedBuffer, value, []);
		if (!sharedLength) return true;
		try {
			apply(sharedLength, buffer, []);
			return false;
		} catch {
			return true;
		}
	} catch {
		return false;
	}
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
