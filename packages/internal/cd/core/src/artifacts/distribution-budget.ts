import { checkEntry } from "../_generated/cue/release/parse.js";
import { ARTIFACT_REASON, ArtifactStoreError } from "./reasons.js";

export const distributionLimits = Object.freeze({
	downloadBytes: 512 * 1024 * 1024,
	expandedBytes: 1024 * 1024 * 1024,
	memberBytes: 64 * 1024 * 1024,
	pathBytes: 240,
	members: 10_000,
	ratio: 100,
});

export type DistributionLimits = Readonly<
	Record<keyof typeof distributionLimits, number>
>;

export function invalidDistribution(): never {
	throw new ArtifactStoreError(
		ARTIFACT_REASON.corrupt,
		"The distribution is damaged, ambiguous or contains an unsafe member.",
		"Supply a complete ZIP, tar or gzip tar containing uniquely named, portable regular files.",
	);
}

function exceeded(label: keyof DistributionLimits, bound: number): never {
	throw new ArtifactStoreError(
		ARTIFACT_REASON.tooLarge,
		`Distribution exceeds ${label} limit ${bound}.`,
		"Select a smaller prebuilt distribution that fits the destination.",
	);
}

function enforce(
	label: keyof DistributionLimits,
	value: number,
	bound: number,
) {
	if (!Number.isSafeInteger(value) || value < 0) invalidDistribution();
	if (value > bound) exceeded(label, bound);
}

export class DistributionBudget {
	readonly limits: DistributionLimits;
	private readonly paths = new Map<string, string>();
	private readonly directories = new Set<string>();
	private readonly entries = new Set<string>();
	private total = 0;
	private count = 0;

	constructor(
		private readonly download: number,
		options: Partial<DistributionLimits> = {},
	) {
		const cap = (key: keyof DistributionLimits) => {
			const value = options[key] ?? distributionLimits[key];
			if (!Number.isSafeInteger(value) || value < 1) invalidDistribution();
			return Math.min(value, distributionLimits[key]);
		};
		const limits = {
			downloadBytes: cap("downloadBytes"),
			expandedBytes: cap("expandedBytes"),
			memberBytes: cap("memberBytes"),
			pathBytes: cap("pathBytes"),
			members: cap("members"),
			ratio: cap("ratio"),
		};
		this.limits = limits;
		enforce("downloadBytes", download, limits.downloadBytes);
	}

	countMember() {
		enforce("members", ++this.count, this.limits.members);
	}

	checkExpansion(size: number, packed = this.download) {
		if (!Number.isSafeInteger(packed) || packed < 0) invalidDistribution();
		enforce("expandedBytes", size, distributionLimits.expandedBytes);
		if (size > packed * this.limits.ratio) exceeded("ratio", this.limits.ratio);
	}

	member(raw: string, directory: boolean, size: number) {
		this.countMember();
		enforce("memberBytes", size, this.limits.memberBytes);
		enforce("expandedBytes", this.total + size, this.limits.expandedBytes);
		this.total += size;
		this.checkExpansion(this.total);
		if (directory && size !== 0) invalidDistribution();
		const trimmed = directory && raw.endsWith("/") ? raw.slice(0, -1) : raw;
		const name = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
		enforce("pathBytes", Buffer.byteLength(name), this.limits.pathBytes);
		if (this.entries.has(name)) invalidDistribution();
		if (name === "." && directory && raw === "./") {
			this.entries.add(name);
			return name;
		}
		if (!checkEntry(name).ok) invalidDistribution();
		let path = "";
		for (const part of name.split("/")) {
			path = path ? `${path}/${part}` : part;
			const key = path.toLowerCase();
			const existing = this.paths.get(key);
			if (existing && existing !== path) invalidDistribution();
			this.paths.set(key, path);
			if (path !== name || directory) {
				if (this.entries.has(path) && !this.directories.has(path))
					invalidDistribution();
				this.directories.add(path);
			} else if (this.directories.has(path)) invalidDistribution();
		}
		this.entries.add(name);
		return name;
	}
}
