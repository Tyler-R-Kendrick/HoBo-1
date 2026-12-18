#!/usr/bin/env node
import { parseCliRequest } from "@hobo/commands/argv";

const args = process.argv.slice(2);
const parsed =
	args[0] === "fleet" || args[0] === "cd" ? undefined : parseCliRequest(args);
if (parsed && "result" in parsed) {
	const { stdout, stderr, exitCode } = parsed.result;
	if (stdout) process.stdout.write(stdout);
	if (stderr) process.stderr.write(stderr);
	process.exitCode = exitCode;
} else await import("./hobo.js");
