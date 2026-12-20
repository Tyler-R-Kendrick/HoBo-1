import { isAbsolute } from "node:path";

import {
	isArray,
	isCount,
	type Json,
	malformed,
	readObject,
	readOnly,
	readString,
} from "./pins-json.ts";

export { PinsError, type PinsErrorCode } from "./pins-error.ts";
export type { Json, JsonObject } from "./pins-json.ts";

export const PINS_FILE = "tools/pins/siblings.json";

export interface GitPin {
	readonly path: string;
	readonly repo: string;
	readonly branch: string;
	readonly sparse: readonly string[] | null;
}

export interface AssetArchive {
	readonly format: "tar.gz";
	readonly member: string;
}

export interface AssetFile {
	readonly url: string;
	readonly sha256: string;
	readonly size: number;
	readonly entry: string;
	readonly archive?: AssetArchive;
}

export interface AssetPin {
	readonly repo: string;
	readonly tag: string;
	readonly files: Readonly<Record<string, AssetFile>>;
}

export interface VendorPin {
	readonly from: string;
	readonly path: string;
	readonly dest: string;
}

export interface Pins {
	readonly schemaVersion: 1;
	readonly git: Readonly<Record<string, GitPin>>;
	readonly assets: Readonly<Record<string, AssetPin | null>>;
	readonly vendor: Readonly<Record<string, VendorPin>>;
}

export interface ParseOptions {
	readonly allowLocal?: boolean;
}

const NAME = /^[a-z0-9][a-z0-9-]*$/u;
const TARGET = /^[a-z0-9]+-[a-z0-9_]+$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const SEGMENT = /^[A-Za-z0-9._@+-]+$/u;
const FILE_NAME = /^[A-Za-z0-9._@+-]{1,200}$/u;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/+-]*$/u;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_ASSET_BYTES = 2 * 1024 ** 3;

const MEMBER =
	/^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/u;
const ARCHIVE_SUFFIX = /\.(?:tar\.gz|tgz)$/u;

export function isSafeRef(value: string): boolean {
	return REF.test(value) && !value.includes("..") && !value.includes("//");
}

export function isArchiveMember(value: string): boolean {
	return MEMBER.test(value);
}

export function isFileName(value: string): boolean {
	return FILE_NAME.test(value) && value !== "." && value !== "..";
}

export function isRepoPath(value: string): boolean {
	return (
		!value.startsWith("-") &&
		value
			.split("/")
			.every((part) => part !== "." && part !== ".." && SEGMENT.test(part))
	);
}

function hasControlOrSpace(value: string): boolean {
	for (const char of value) {
		const code = char.codePointAt(0) ?? 0;
		if (code <= 0x20 || code === 0x7f) return true;
	}
	return false;
}

export function assertAllowedUrl(
	value: string,
	allowLocal: boolean,
	where: string,
): URL {
	if (hasControlOrSpace(value)) {
		return malformed(
			where,
			"a URL must not contain a space or a control character",
		);
	}
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return malformed(where, `${value} is not a URL`);
	}
	const local =
		allowLocal && url.protocol === "http:" && LOOPBACK.has(url.hostname);
	if (url.protocol !== "https:" && !local) {
		return malformed(where, `${value} must be an https:// URL`);
	}
	if (url.username !== "" || url.password !== "") {
		return malformed(where, "a URL must not carry credentials");
	}
	return url;
}

function readPath(value: Json | undefined, where: string): string {
	const path = readString(value, where);
	return isRepoPath(path)
		? path
		: malformed(where, `${path} must stay inside the repository`);
}
export function checkRepoUrl(
	repo: string,
	where: string,
	allowLocal: boolean,
): string {
	const local = allowLocal && (isAbsolute(repo) || repo.startsWith("file://"));
	if (!local) assertAllowedUrl(repo, allowLocal, where);
	return repo;
}

export function isReleaseTag(value: string): boolean {
	return TAG.test(value);
}

function readRepo(
	value: Json | undefined,
	where: string,
	options: ParseOptions,
): string {
	return checkRepoUrl(
		readString(value, where),
		where,
		options.allowLocal === true,
	);
}
function mapEntries<T>(
	value: Json | undefined,
	where: string,
	parse: (entry: Json | undefined, at: string) => T,
): Readonly<Record<string, T>> {
	const object = readObject(value, where);
	const entries = Object.entries(object).map(([name, entry]) => {
		if (!NAME.test(name))
			malformed(
				`${where}.${name}`,
				"name must be lowercase letters, digits and dashes",
			);
		return [name, parse(entry, `${where}.${name}`)] as const;
	});
	return Object.freeze(Object.fromEntries(entries));
}

function parseGitPin(
	value: Json | undefined,
	where: string,
	options: ParseOptions,
): GitPin {
	const object = readObject(value, where);
	readOnly(object, ["path", "repo", "branch", "sparse"], where);
	const branch = readString(object.branch, `${where}.branch`);
	if (!isSafeRef(branch))
		malformed(`${where}.branch`, `${branch} is not a branch name`);
	const raw = object.sparse;
	let sparse: readonly string[] | null = null;
	if (raw !== null && raw !== undefined) {
		if (!isArray(raw) || raw.length === 0)
			malformed(`${where}.sparse`, "must be null or a non-empty list");
		sparse = Object.freeze(
			raw.map((entry, index) => readPath(entry, `${where}.sparse[${index}]`)),
		);
	}
	return Object.freeze({
		path: readPath(object.path, `${where}.path`),
		repo: readRepo(object.repo, `${where}.repo`, options),
		branch,
		sparse,
	});
}

function parseAssetFile(
	value: Json | undefined,
	where: string,
	options: ParseOptions,
): AssetFile {
	const object = readObject(value, where);
	readOnly(object, ["url", "sha256", "size", "entry", "archive"], where);
	const sha256 = readString(object.sha256, `${where}.sha256`);
	if (!SHA256.test(sha256))
		malformed(`${where}.sha256`, "must be 64 lowercase hex characters");
	const size = object.size;
	if (!isCount(size) || size > MAX_ASSET_BYTES)
		malformed(`${where}.size`, "must be a positive integer byte count");
	const entry = readString(object.entry, `${where}.entry`);
	if (!isFileName(entry)) {
		malformed(`${where}.entry`, `${entry} must be a plain file name`);
	}
	const url = readString(object.url, `${where}.url`);
	assertAllowedUrl(url, options.allowLocal === true, `${where}.url`);
	if (object.archive === undefined) {
		return Object.freeze({ url, sha256, size, entry });
	}
	const archive = parseAssetArchive(object.archive, `${where}.archive`);
	const published = new URL(url).pathname.split("/").pop() ?? "";
	if (!isFileName(published) || !ARCHIVE_SUFFIX.test(published)) {
		malformed(
			`${where}.url`,
			`an archive pin's file must be a plain .tar.gz file name, got ${published}`,
		);
	}
	if (entry === published) {
		malformed(
			`${where}.entry`,
			`${entry} is the archive's own file name; the entry it is unpacked to must be named something else`,
		);
	}
	return Object.freeze({ url, sha256, size, entry, archive });
}

function parseAssetArchive(
	value: Json | undefined,
	where: string,
): AssetArchive {
	const object = readObject(value, where);
	readOnly(object, ["format", "member"], where);
	const format = readString(object.format, `${where}.format`);
	if (format !== "tar.gz") {
		malformed(
			`${where}.format`,
			`${format} is not an archive format the pins read (tar.gz)`,
		);
	}
	const member = readString(object.member, `${where}.member`);
	if (!isArchiveMember(member)) {
		malformed(
			`${where}.member`,
			`${JSON.stringify(member)} must be a relative path of plain segments, none of them . or ..`,
		);
	}
	return Object.freeze({ format: "tar.gz", member });
}

function parseAssetPin(
	value: Json | undefined,
	where: string,
	options: ParseOptions,
): AssetPin | null {
	if (value === null) return null;
	const object = readObject(value, where);
	readOnly(object, ["repo", "tag", "files"], where);
	const tag = readString(object.tag, `${where}.tag`);
	if (!isReleaseTag(tag))
		malformed(`${where}.tag`, `${tag} is not a release tag`);
	const filesObject = readObject(object.files, `${where}.files`);
	for (const target of Object.keys(filesObject)) {
		if (!TARGET.test(target))
			malformed(`${where}.files.${target}`, "target must look like linux-x64");
	}
	const files = Object.fromEntries(
		Object.entries(filesObject).map(([target, file]) => [
			target,
			parseAssetFile(file, `${where}.files.${target}`, options),
		]),
	);
	if (Object.keys(files).length === 0)
		malformed(`${where}.files`, "must publish at least one target");
	return Object.freeze({
		repo: readRepo(object.repo, `${where}.repo`, options),
		tag,
		files: Object.freeze(files),
	});
}

function parseVendorPin(value: Json | undefined, where: string): VendorPin {
	const object = readObject(value, where);
	readOnly(object, ["from", "path", "dest"], where);
	const from = readString(object.from, `${where}.from`);
	if (!SEGMENT.test(from) || from === "." || from === "..") {
		malformed(
			`${where}.from`,
			`${from} must be the name of a sibling directory`,
		);
	}
	return Object.freeze({
		from,
		path: readPath(object.path, `${where}.path`),
		dest: readPath(object.dest, `${where}.dest`),
	});
}

export function parsePins(text: string, options: ParseOptions = {}): Pins {
	let json: Json;
	try {
		json = JSON.parse(text);
	} catch (error) {
		return malformed(
			"siblings.json",
			`not JSON (${error instanceof Error ? error.message : "parse error"})`,
		);
	}
	const root = readObject(json, "siblings.json");
	readOnly(root, ["schemaVersion", "git", "assets", "vendor"], "siblings.json");
	if (root.schemaVersion !== 1)
		malformed("siblings.json.schemaVersion", "must be 1");
	const pins: Pins = Object.freeze({
		schemaVersion: 1,
		git: mapEntries(root.git, "git", (entry, at) =>
			parseGitPin(entry, at, options),
		),
		assets: mapEntries(root.assets, "assets", (entry, at) =>
			parseAssetPin(entry, at, options),
		),
		vendor: mapEntries(root.vendor, "vendor", parseVendorPin),
	});
	const seen = new Set<string>();
	for (const name of [
		...Object.keys(pins.git),
		...Object.keys(pins.assets),
		...Object.keys(pins.vendor),
	]) {
		if (seen.has(name))
			malformed(
				"siblings.json",
				`the name ${name} is used by more than one pin`,
			);
		seen.add(name);
	}
	return pins;
}
