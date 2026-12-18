import {
	checkPinnedDashboard,
	type ParsedPinnedDashboard,
	parsePinnedDashboard,
} from "./_generated/cue/claude_app/parse.js";
import type { PinnedDashboard } from "./_generated/cue/claude_app/types.js";

export type StoredFields = Readonly<
	Record<string, string | number | boolean | null>
>;

type Snapshot = Readonly<{ data(): StoredFields }>;

export type PinStore = Readonly<{
	collection(path: string): Readonly<{
		get(): Promise<Readonly<{ docs: readonly Snapshot[] }>>;
	}>;
	doc(path: string): Readonly<{
		set(data: PinnedDashboard): Promise<void>;
		delete(): Promise<void>;
	}>;
}>;

export type PinnedDashboardRecord = ParsedPinnedDashboard;

export function pinsPath(userId: string): string {
	return `data/users/${userId}/lists/dashboards`;
}

export function pinId(title: string, pinnedAtMs: number): string {
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return `${slug || "dashboard"}-${pinnedAtMs}`;
}

export function pinDashboard(
	title: string,
	request: string,
	program: string,
	pinnedAtMs: number,
): ParsedPinnedDashboard {
	return parsePinnedDashboard({
		id: pinId(title, pinnedAtMs),
		title: title.slice(0, 80) || "Dashboard",
		request: request.slice(0, 500),
		program,
		pinnedAtMs,
	});
}

export async function listPins(
	db: PinStore,
	userId: string,
): Promise<readonly ParsedPinnedDashboard[]> {
	const snapshot = await db.collection(pinsPath(userId)).get();
	return snapshot.docs
		.flatMap((doc) => {
			const pin = checkPinnedDashboard(doc.data());
			return pin.ok ? [pin.value] : [];
		})
		.sort((a, b) => b.pinnedAtMs - a.pinnedAtMs);
}

export async function savePin(
	db: PinStore,
	userId: string,
	pin: ParsedPinnedDashboard,
): Promise<void> {
	await db.doc(`${pinsPath(userId)}/${pin.id}`).set({ ...pin });
}

export async function removePin(
	db: PinStore,
	userId: string,
	id: string,
): Promise<void> {
	await db.doc(`${pinsPath(userId)}/${id}`).delete();
}
