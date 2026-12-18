import { fileURLToPath } from 'node:url';
import path from 'node:path';
const pricingRoot = process.env.BROKER_METER_VERIFY_PRICING_ROOT ?? path.resolve('packages/internal/economics/pricing');
export default {
  resolve: { alias: { '@hobo/economics-pricing': path.resolve(pricingRoot, 'src/index.ts') } },
  test: { setupFiles: [fileURLToPath(new URL('../../../../test/setup/install-sqlite-provider.ts', import.meta.url))], environment: 'node', include: ['test/**/*.test.ts'], maxWorkers: 1, fileParallelism: false }
};
