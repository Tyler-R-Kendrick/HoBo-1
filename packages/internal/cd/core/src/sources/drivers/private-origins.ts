import { BlockList, isIP } from "node:net";
import { checkPrivateSourceOrigins } from "../../_generated/cue/resolution/parse.js";

const privateV4 = new BlockList();
privateV4.addSubnet("10.0.0.0", 8);
privateV4.addSubnet("172.16.0.0", 12);
privateV4.addSubnet("192.168.0.0", 16);
const privateV6 = new BlockList();
privateV6.addSubnet("fd00::", 8, "ipv6");
const reservedV6 = new BlockList();
reservedV6.addSubnet("fd00:ec2::", 32, "ipv6");

function family(address: string) {
	if (isIP(address) === 4 && privateV4.check(address)) return "ipv4";
	if (
		isIP(address) === 6 &&
		!address.includes("%") &&
		privateV6.check(address, "ipv6") &&
		!reservedV6.check(address, "ipv6")
	)
		return "ipv6";
	return undefined;
}

function invalid(): never {
	throw new Error("Invalid private source enrollment.");
}

type Enrollment = Readonly<{
	origin: string;
	addresses: readonly string[];
}>;

export class PrivateSourceOrigins {
	readonly #pins = new Map<string, BlockList>();

	constructor(entries: readonly Enrollment[]) {
		const enrollment = checkPrivateSourceOrigins(entries);
		if (!enrollment.ok) invalid();
		for (const { origin, addresses } of enrollment.value) {
			const target = URL.parse(origin);
			if (
				!target ||
				target.origin !== origin ||
				isIP(target.hostname) ||
				target.hostname.length > 253 ||
				this.#pins.has(origin)
			)
				invalid();
			const pins = new BlockList();
			for (const address of addresses) {
				const type = family(address);
				if (!type || pins.check(address, type)) invalid();
				pins.addAddress(address, type);
			}
			this.#pins.set(origin, pins);
		}
	}

	has(origin: string): boolean {
		return this.#pins.has(origin);
	}

	allows(origin: string, address: string): boolean {
		const type = family(address);
		return !!type && !!this.#pins.get(origin)?.check(address, type);
	}
}

export interface SourceNetworkPolicy {
	readonly privateOrigins?: PrivateSourceOrigins;
	privateAccessValid?(): Promise<boolean>;
}
