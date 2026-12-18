import { openSqlite } from "@hobo/core/sqlite";
import { describe, expect, it } from "vitest";
import { planCompose } from "../src/release/compose.js";
import {
	openReleaseSettings,
	type SettingChange,
} from "../src/release/settings.js";
import { composeAuthority, composeSource } from "./support/compose-app.js";

const project: SettingChange = {
	level: "project",
	phase: "runtime",
	name: "AUTH",
	owner: "owner://DEFAULT",
};
const environment: SettingChange = {
	...project,
	level: "environment",
	owner: "owner://ENV",
};
const service: SettingChange = {
	...project,
	level: "service",
	owner: "owner://WEB",
	service: "web",
};
const build: SettingChange = {
	...service,
	name: "CACHE",
	phase: "build",
	owner: "owner://CACHE",
};
const canary = "sensitive-value-88";
function station() {
	const db = openSqlite(":memory:");
	let version = 1;
	const source = JSON.stringify(composeSource());
	function open(env = "prod") {
		const review = planCompose(source, {
			...composeAuthority,
			scope: { ...composeAuthority.scope, environment: env },
		});
		return openReleaseSettings(db, review, {
			authorize: () => true,
			inspect(deployment, _, __, owner) {
				if (owner === "owner://BROKEN") throw new Error(canary);
				if (owner === "owner://DEFAULT")
					return { deployment: "north:demo:prod", version: 1 };
				return { deployment, version: owner === "owner://WEB" ? version : 1 };
			},
		});
	}
	const settings = open();
	function submit(edits: readonly SettingChange[] | "undo") {
		return settings.apply(edits, settings.preview(edits).digest);
	}
	return {
		db,
		settings,
		submit,
		open,
		rotate() {
			version++;
		},
	};
}
describe("configuration review", () => {
	it("resolves layered overrides and deletion, rebuilds over restart and restores owner identities on undo", () => {
		const s = station();
		try {
			s.submit([project, environment, service, build]);
			const refs: string[] = [];
			expect(
				s.settings.deliver("web", (action, _, items) => {
					expect(action).toBe("rebuild");
					for (const item of items) refs.push(item.owner);
					return true;
				}),
			).toBe(true);
			expect(refs.sort()).toEqual([
				"owner://CACHE",
				"owner://STORAGE",
				"owner://WEB",
			]);
			expect(s.settings.deliver("web", () => true)).toBe(false);
			const inherit = s.submit([{ ...service, owner: null }]);
			expect(inherit.changes).toEqual([
				{
					name: "AUTH",
					service: "web",
					phase: "runtime",
					from: "service",
					to: "environment",
					reason: "replaced",
				},
			]);
			expect(inherit.affected).toEqual([{ service: "web", action: "restart" }]);
			expect(s.submit("undo").changes[0].to).toBe("service");
			s.settings.deliver("web", (action, _, items) => {
				expect(action).toBe("restart");
				expect(items.some((item) => item.owner === "owner://WEB")).toBe(true);
				return true;
			});
			expect(
				s.submit([{ ...environment, owner: null }]).changes.map((c) => c.to),
			).toEqual(["project", "project"]);
		} finally {
			s.db.close();
		}
	});
	it("blocks cross-environment defaults and missing locators without exposing input or owner errors", () => {
		const s = station();
		try {
			s.submit([project]);
			const preview = s.open("preview");
			const denied = preview.preview([project]);
			expect(denied.blocked).toBe(true);
			expect(() => preview.apply([project], denied.digest)).toThrow(
				"Configuration",
			);
			expect(s.open().preview([]).changes).toEqual([]);
			const broken = [{ ...build, owner: "owner://BROKEN" }];
			const result = s.settings.preview(broken);
			expect(result.blocked).toBe(true);
			expect(JSON.stringify(result)).not.toContain("owner://");
			expect(JSON.stringify(result)).not.toContain(canary);
			expect(() => s.settings.apply(broken, result.digest)).toThrow(
				"Configuration",
			);
			expect(() => s.settings.preview([{ ...project, owner: canary }])).toThrow(
				/^Configuration unavailable/,
			);
			expect(
				JSON.stringify(s.db.prepare("SELECT * FROM settings_entries").all()),
			).not.toContain(canary);
		} finally {
			s.db.close();
		}
	});
	it("rejects stale reviews on competing edits and owner rotations, and redelivers only approved metadata", () => {
		const s = station();
		try {
			const stale = s.settings.preview([service]);
			s.submit([project]);
			expect(() => s.settings.apply([service], stale.digest)).toThrow(
				"Configuration",
			);
			s.submit([service]);
			const prior = s.settings.preview([]);
			s.rotate();
			expect(() => s.settings.apply([], prior.digest)).toThrow("Configuration");
			expect(() => s.settings.deliver("web", () => true)).toThrow(
				"Configuration",
			);
			const rotation = s.submit([]);
			expect(rotation.changes).toHaveLength(1);
			expect(rotation.changes[0]).toMatchObject({
				service: "web",
				reason: "rotated",
			});
			expect(() =>
				s.settings.deliver("web", () => {
					throw new Error(canary);
				}),
			).toThrow("Configuration");
			expect(s.settings.deliver("web", () => true)).toBe(true);
		} finally {
			s.db.close();
		}
	});
});

it("authenticates canonical reference snapshots on replay and before delivery", () => {
	const lane = station();
	try {
		const { settings, db } = lane;
		const edits = [project, environment, service, build];
		const approval = settings.preview(edits);
		expect(settings.preview([...edits].reverse())).toEqual(approval);
		settings.apply([...edits].reverse(), approval.digest);
		expect(settings.preview([service]).digest).toBe(
			settings.preview([]).digest,
		);
		db.prepare(
			"UPDATE settings_entries SET owner=? WHERE service=? AND version IS NOT NULL",
		).run("owner://OTHER", "web");
		let delivered = false;
		expect(() =>
			settings.deliver("web", () => {
				delivered = true;
				return true;
			}),
		).toThrow("Configuration");
		expect(delivered).toBe(false);
		expect(() => settings.preview([])).toThrow("Configuration");
	} finally {
		lane.db.close();
	}
});
