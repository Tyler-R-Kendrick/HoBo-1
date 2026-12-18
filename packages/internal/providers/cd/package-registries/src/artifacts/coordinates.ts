import type { OciReference as OciCoordinate } from "../_generated/coordinates_pb.js";

export type OciReference = Readonly<
	Omit<OciCoordinate, "$typeName" | "$unknown">
>;

export function parseOciReference(value: string): OciReference | undefined {
	let rest = value.startsWith("oci://") ? value.slice("oci://".length) : value;
	if (rest === "" || /\s/.test(rest) || rest.includes("://")) return undefined;
	let digest = "";
	const at = rest.indexOf("@");
	if (at >= 0) {
		digest = rest.slice(at + 1);
		if (!/^sha256:[0-9a-f]{64}$/.test(digest)) return undefined;
		rest = rest.slice(0, at);
	}
	const slash = rest.indexOf("/");
	if (slash === 0) return undefined;
	let registry = slash < 0 ? "docker.io" : rest.slice(0, slash);
	let path = slash < 0 ? rest : rest.slice(slash + 1);
	if (!/[.:]/.test(registry) && registry !== "localhost") {
		path = `${registry}/${path}`;
		registry = "docker.io";
	}
	let tag = "";
	const colon = path.lastIndexOf(":");
	if (colon > path.lastIndexOf("/")) {
		tag = path.slice(colon + 1);
		path = path.slice(0, colon);
		if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) return undefined;
	}
	if (
		!/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(
			path,
		)
	)
		return undefined;
	if (registry === "docker.io" && !path.includes("/")) path = `library/${path}`;
	if (!/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(registry)) return undefined;
	return { registry, repository: path, tag, digest };
}

export function registryHost(reference: OciReference): string {
	return reference.registry === "docker.io"
		? "registry-1.docker.io"
		: reference.registry;
}
