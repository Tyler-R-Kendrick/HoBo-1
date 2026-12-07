import path from 'node:path';
const pricingRoot = process.env.BROKER_QUOTE_VERIFY_PRICING_ROOT ?? path.resolve('packages/economics/pricing');
export default {
  resolve: { alias: { '@hobo/economics-pricing': path.resolve(pricingRoot, 'src/index.ts') } },
  test: { experimental: { fsModuleCache: true }, environment: 'node', include: ['test/**/*.test.ts'], maxWorkers: 1, fileParallelism: false }
};
