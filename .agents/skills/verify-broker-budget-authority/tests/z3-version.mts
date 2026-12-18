import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pinnedZ3, runProofs, Z3_VERSION } from '../../../../scripts/checks/z3-proof.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-z3-guard-'));
const smt = pathToFileURL(
	path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../scripts/checks/smt.mts'),
).href;

function fakeZ3(version: string): string {
	const file = path.join(scratch, `z3-${version}`);
	writeFileSync(
		file,
		`#!/bin/sh\nwhile read -r line; do\n\tcase "$line" in\n\t*get-info*) echo '(:version "${version}")' ;;\n\t*hobo-z3-done*) echo hobo-z3-done ;;\n\tesac\ndone\n`,
	);
	chmodSync(file, 0o755);
	return file;
}

try {
	await assert.rejects(pinnedZ3(fakeZ3('0.0.0')), /expected Z3 4\.15\.4, got 0\.0\.0/);
	await assert.rejects(pinnedZ3(path.join(scratch, 'missing-z3')), /expected Z3 4\.15\.4/);

	const z3 = await pinnedZ3();
	try {
		assert.equal(await z3.version(), Z3_VERSION);
		const proof = path.join(scratch, 'batch_proof.mts');
		writeFileSync(
			proof,
			`import { Int, Solver, gt, print, unsat } from ${JSON.stringify(smt)};\nexport default async function proof() {\n\tconst x = Int('x');\n\tconst s = new Solver();\n\ts.add(gt(x, 1), gt(1, x));\n\tprint((await s.check()) === unsat ? 'PASS batch' : 'FAIL batch');\n}\n`,
		);
		const batched = await runProofs([{ proof }, { proof }], {}, z3);
		assert.deepEqual(batched.map((result) => [result.status, result.stdout]), [
			[0, 'PASS batch\n'],
			[0, 'PASS batch\n'],
		]);
	} finally {
		z3.close();
	}
	console.log('Z3 version guard rejected a wrong and a missing solver and ran a batch on the pinned one');
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
