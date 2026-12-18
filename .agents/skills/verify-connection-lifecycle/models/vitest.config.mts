import { fileURLToPath } from 'node:url';
export default { test: { setupFiles: [fileURLToPath(new URL('../../../../test/setup/install-sqlite-provider.ts', import.meta.url))], include: ['test/connection-lifecycle.property.test.ts', 'test/connection-replay-alias.test.ts'] } };
