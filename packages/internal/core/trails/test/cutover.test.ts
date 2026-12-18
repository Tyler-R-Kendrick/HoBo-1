import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { localMoveAuthority } from "../src/recovery/cutover.js";
import { assessMove, rehearseMove } from "../src/recovery/rehearsal.js";
import { receiptStore } from "./support/receipt-store.js";

it.each(["success", "before", "after"])(
	"serves a single writer through %s",
	async (point) => {
		const parent = mkdtempSync(join(tmpdir(), "cutover-"));
		const app = receiptStore(parent);
		onTestFinished(() => {
			app.db.close();
			rmSync(parent, { recursive: true, force: true });
		});
		const { input, home, verify } = app;
		const root = join(parent, "authority"),
			destination = join(parent, "destination");
		const authority = localMoveAuthority(root, home, destination);
		const now = () => Math.floor(performance.now());
		const proof = await rehearseMove(
			input,
			assessMove(input).digest,
			async () => app.capture(),
			join(parent, "scratch"),
			{ verify, now },
		);
		const write = (dir: string, id: number) => {
			const db = new DatabaseSync(join(dir, "receipt.db"));
			try {
				db.prepare(
					"INSERT INTO receipt SELECT ?,sha FROM receipt WHERE id=1",
				).run(id);
			} finally {
				db.close();
			}
		};
		await authority.withWriter(async (dir) => write(dir, 2));
		const stages: number[] = [];
		let denied = 0;
		const competing = localMoveAuthority(root, home, destination);
		const report = await authority.cutover(
			input,
			proof,
			authority.confirmation(proof),
			{
				now,
				verify,
				async drain(source) {
					write(source, 3);
					return 0;
				},
				async capture(source) {
					return ["receipt.db", "image"].map((path) => ({
						path,
						bytes: readFileSync(join(source, path)),
					}));
				},
				async readProbe(target, percent) {
					stages.push(percent);
					try {
						await competing.withWriter(async (dir) => write(dir, 99));
					} catch {
						denied++;
					}
					if (point === "before" && percent === 10) return false;
					return verify(target);
				},
				async afterActivation() {
					await competing.withWriter(async (dir) => write(dir, 4));
					return point !== "after";
				},
			},
		);
		expect(stages).toEqual(point === "before" ? [1, 10] : [1, 10, 100]);
		expect(denied).toBe(stages.length);
		expect(report.status).toBe(
			point === "before"
				? "returned"
				: point === "after"
					? "reconcile"
					: "switched",
		);
		expect(report.withinLimits).toBe(true);
		if (point === "before")
			await authority.withWriter(async (dir) => write(dir, 4));
		if (point === "after")
			await expect(
				competing.withWriter(async (dir) => write(dir, 5)),
			).rejects.toThrow("Reconcile");
		const current = point === "after" ? report.target : authority.route();
		if (!current) throw new Error("Committed data unavailable");
		const db = new DatabaseSync(join(current, "receipt.db"), {
			readOnly: true,
		});
		try {
			expect(
				db
					.prepare("SELECT id FROM receipt ORDER BY id")
					.all()
					.map((row) => row.id),
			).toEqual([1, 2, 3, 4]);
		} finally {
			db.close();
		}
		expect(await verify(home)).toBe(true);
		console.log(
			JSON.stringify({
				point,
				status: report.status,
				elapsed: report.recoveryMs,
				downtime: report.downtimeMs,
				bytes: report.transferBytes,
				priceMicros: report.price.total,
			}),
		);
	},
);
