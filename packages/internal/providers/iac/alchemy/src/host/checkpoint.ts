export function readCheckpoint(receipt: {
	readonly stream: string;
	readonly version: number;
	readonly sig?: string | undefined;
}) {
	const { stream, version, sig } = receipt;
	return sig === undefined ? { stream, version } : { stream, version, sig };
}
