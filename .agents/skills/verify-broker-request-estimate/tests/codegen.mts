import {spawnSync} from 'node:child_process';
const result=spawnSync(process.execPath,['--import','./scripts/lib/ts-loader.mts','tools/schema-tools/src/cli.ts','--check','--filter','packages/internal/economics/broker'],{stdio:'inherit'});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
