import { fileURLToPath } from 'node:url';
export default { test: { setupFiles: [fileURLToPath(new URL('../../../../test/setup/install-sqlite-provider.ts', import.meta.url))], environment: 'node', include: ['test/**/*.test.ts','contracts/consumer/**/*.test.ts'], maxWorkers: 1, fileParallelism: false } };
