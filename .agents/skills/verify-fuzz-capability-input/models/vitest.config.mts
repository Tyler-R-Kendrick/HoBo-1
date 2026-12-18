import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { setupFiles: [fileURLToPath(new URL('../../../../test/setup/install-sqlite-provider.ts', import.meta.url))], environment: 'node', pool: 'forks', testTimeout: 10000, hookTimeout: 10000, reporters: ['dot'] } });
