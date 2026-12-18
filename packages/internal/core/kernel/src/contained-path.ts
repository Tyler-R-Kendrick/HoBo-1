import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

export type ContainedPath = string & { readonly __brand: "ContainedPath" };

export type ArchiveLink = Readonly<{
	kind: "symlink" | "hardlink";
	target: string;
}>;

export type PathEscapeReason =
	| "empty"
	| "nul"
	| "backslash"
	| "absolute"
	| "parent-segment"
	| "symlink-escape"
	| "symlink-loop"
	| "link-escape";

export class PathEscapeError extends Error {
	readonly code = "HOBO_CORE_PATH_ESCAPE";
	readonly root: string;
	readonly member: string;
	readonly reason: PathEscapeReason;

	constructor(root: string, member: string, reason: PathEscapeReason) {
		super(
			`archive member ${JSON.stringify(member)} leaves ${JSON.stringify(root)} (${reason})`,
		);
		this.name = "PathEscapeError";
		this.root = root;
		this.member = member;
		this.reason = reason;
	}
}

const MAX_SYMLINK_HOPS = 40;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

function memberSegments(
	root: string,
	member: string,
	escapeReason: PathEscapeReason,
): readonly string[] {
	if (member === "") throw new PathEscapeError(root, member, "empty");
	if (member.includes("\0")) throw new PathEscapeError(root, member, "nul");
	if (member.includes("\\"))
		throw new PathEscapeError(root, member, "backslash");
	if (member.startsWith("/") || WINDOWS_DRIVE.test(member))
		throw new PathEscapeError(
			root,
			member,
			escapeReason === "parent-segment" ? "absolute" : escapeReason,
		);
	const segments = member
		.split("/")
		.filter((segment) => segment !== "" && segment !== ".");
	if (segments.includes(".."))
		throw new PathEscapeError(root, member, escapeReason);
	return segments;
}

function isWithin(root: string, path: string): boolean {
	return path === root || path.startsWith(`${root}${sep}`);
}

function lstatOrUndefined(path: string) {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

function walkPhysically(
	root: string,
	realRoot: string,
	member: string,
	segments: readonly string[],
): void {
	const pending = [...segments];
	let current = realRoot;
	let hops = 0;
	let missing = false;
	while (pending.length > 0) {
		const segment = pending.shift() as string;
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			current = dirname(current);
			if (!isWithin(realRoot, current))
				throw new PathEscapeError(root, member, "symlink-escape");
			continue;
		}
		const next = join(current, segment);
		const stat = missing ? undefined : lstatOrUndefined(next);
		if (stat === undefined) missing = true;
		if (stat === undefined || !stat.isSymbolicLink()) {
			current = next;
			continue;
		}
		hops += 1;
		if (hops > MAX_SYMLINK_HOPS)
			throw new PathEscapeError(root, member, "symlink-loop");
		const target = readlinkSync(next);
		if (isAbsolute(target) || target.includes("\\") || target.includes("\0"))
			throw new PathEscapeError(root, member, "symlink-escape");
		pending.unshift(...target.split("/"));
	}
}

function realRootOf(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		return resolve(root);
	}
}

function containedLinkTarget(
	root: string,
	realRoot: string,
	member: string,
	memberSegmentsList: readonly string[],
	link: ArchiveLink,
): void {
	if (link.kind === "hardlink") {
		const segments = memberSegments(root, link.target, "link-escape");
		walkPhysically(root, realRoot, member, segments);
		return;
	}
	if (link.target === "")
		throw new PathEscapeError(root, member, "link-escape");
	if (link.target.includes("\0") || link.target.includes("\\"))
		throw new PathEscapeError(root, member, "link-escape");
	if (link.target.startsWith("/") || WINDOWS_DRIVE.test(link.target))
		throw new PathEscapeError(root, member, "link-escape");
	walkPhysically(root, realRoot, member, [
		...memberSegmentsList.slice(0, -1),
		...link.target.split("/"),
	]);
}

export function resolveInside(
	root: string,
	member: string,
	link?: ArchiveLink,
): ContainedPath {
	const segments = memberSegments(root, member, "parent-segment");
	const realRoot = realRootOf(root);
	walkPhysically(root, realRoot, member, segments);
	if (link !== undefined)
		containedLinkTarget(root, realRoot, member, segments, link);
	return join(resolve(root), ...segments) as ContainedPath;
}
