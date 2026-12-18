import path from 'node:path';
import { defineConfig, mergeConfig } from 'vitest/config';
import cliConfig from '../../../../packages/internal/core/app-build/vitest.config.js';
const component = process.env.BUILD_EPOCH_COMPONENT_ROOT ?? path.resolve('packages/internal/runtime/componentize');
export default mergeConfig(cliConfig, defineConfig({ resolve: { alias: { '@hobo/runtime-componentize': path.join(component, 'src/index.ts') } } }));
