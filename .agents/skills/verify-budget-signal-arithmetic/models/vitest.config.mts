export default { test: { experimental: { fsModuleCache: true }, environment: 'node', include: ['test/**/*.test.ts'], maxWorkers: 1, fileParallelism: false, testTimeout: 30000 } };
