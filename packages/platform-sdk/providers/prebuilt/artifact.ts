import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { isJsonBigInt } from "@hobo/core/json";
import type { ProviderYard } from "@hobo/yards";
import type { ApplicationBundle } from "./application.js";
import type { YardDelivery, YardRelease } from "./contract.js";

export function yardArtifact(app: ApplicationBundle) {
	const entry = app.files.get(app.spec.entry);
	const files = [...app.spec.files].sort();
	if (
		!entry?.length ||
		Buffer.compare(entry, app.entry) ||
		!files.includes(app.spec.entry) ||
		files.length !== app.files.size ||
		new Set(files).size !== files.length
	)
		throw new Error("Inconsistent retained application files.");
	if (app.spec.kind !== "oci") {
		if (files.length === 1) return { artifactDigest: sha256Digest(entry) };
		const members = files.map((path) => {
			const data = app.files.get(path);
			if (!data) throw new Error("Missing retained application file.");
			return [path, sha256Digest(data)];
		});
		return {
			artifactDigest: sha256Digest(Buffer.from(JSON.stringify(members))),
		};
	}
	if (app.files.size !== 1 || app.entry.length > 1024)
		throw new Error("Invalid OCI descriptor.");
	const image = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
		.decode(app.entry)
		.replace(/\r?\n$/u, "");
	const [repository, hash, extra] = image.split("@");
	const artifactDigest = parseDigest(hash ?? "");
	const [authority, ...parts] = (repository ?? "").split("/");
	const [registry, port, tail] = (authority ?? "").split(":");
	if (
		!artifactDigest ||
		extra !== undefined ||
		tail !== undefined ||
		!registry ||
		!parts.length ||
		(port !== undefined &&
			(!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535)) ||
		registry
			.split(".")
			.some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part)) ||
		parts.some((part) => !/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/u.test(part))
	)
		throw new Error("Supply a repository and immutable OCI image digest.");
	return { image, artifactDigest };
}

export function verifyYardRelease(
	release: YardRelease,
	yard: ProviderYard,
	productId: string,
	kinds: YardDelivery["kinds"],
) {
	release.signal.throwIfAborted();
	const owner = parseDigest(release.owner);
	if (
		release.yard !== yard ||
		release.productId !== productId ||
		!kinds.includes(release.app.spec.kind) ||
		!isJsonBigInt(release.fence) ||
		release.fence < 1n ||
		!owner ||
		!parseDigest(release.freight)
	) {
		throw new Error("The release does not match the configured Yard binding.");
	}
	const retained = yardArtifact(release.app);
	if (
		retained.artifactDigest !== release.artifactDigest ||
		(retained.image && retained.image !== release.image)
	) {
		throw new Error(
			"The release must match the retained artifact digest and pinned image.",
		);
	}
	return owner;
}
