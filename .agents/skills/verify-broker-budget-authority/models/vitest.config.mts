import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
export default {
	cacheDir:
		process.env.BROKER_MUTANT_CACHE ??
		path.join(os.tmpdir(), 'hobo-broker-vitest-cache'),
	test: { setupFiles: [fileURLToPath(new URL('../../../../test/setup/install-sqlite-provider.ts', import.meta.url))],
		environment: 'node',
		include: ['test/**/*.test.ts'],
		maxWorkers: 1,
		fileParallelism: false,
	},
};
