import { fileURLToPath } from 'node:url';
export default { test: { setupFiles: [fileURLToPath(new URL('../../../../test/setup/install-sqlite-provider.ts', import.meta.url))], include: ['test/replay/equivalence-cleanup.test.ts', 'test/replay/equivalence.test.ts', 'test/replay/sequence-vector.test.ts', 'test/replay/target-snapshot.test.ts', 'test/replay/sequence-safety.test.ts'] } };
