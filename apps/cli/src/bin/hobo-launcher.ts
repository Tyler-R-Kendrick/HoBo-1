#!/usr/bin/env node
import { createHoboCli, parseArgv } from "@hobo/commands";

function namesAVerb(args: readonly string[]): boolean {
	if (args[0] === "fleet") return true;
	try {
		return parseArgv(args).verb !== null;
	} catch {
		return false;
	}
}

const args = process.argv.slice(2);
if (namesAVerb(args)) await import("./hobo.js");
else {
	const result = await createHoboCli().run(args);
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	process.exitCode = result.exitCode;
}
