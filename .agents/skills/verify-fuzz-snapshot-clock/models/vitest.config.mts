import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { experimental: { fsModuleCache: true }, environment: 'node', pool: 'forks', testTimeout: 10000, hookTimeout: 10000, reporters: ['dot'] } });
