// world hobo:runtime/runtime-primitives@0.1.0
export type * as HoboRuntimeActor010 from './interfaces/hobo-runtime-actor.js'; // import hobo:runtime/actor@0.1.0
export type * as HoboRuntimeAgent010 from './interfaces/hobo-runtime-agent.js'; // import hobo:runtime/agent@0.1.0
export type * as HoboRuntimeCommand010 from './interfaces/hobo-runtime-command.js'; // import hobo:runtime/command@0.1.0
export type * as HoboRuntimeSaga010 from './interfaces/hobo-runtime-saga.js'; // import hobo:runtime/saga@0.1.0
export type * as HoboRuntimeSubscribe010 from './interfaces/hobo-runtime-subscribe.js'; // import hobo:runtime/subscribe@0.1.0
export type * as HoboRuntimeTypes010 from './interfaces/hobo-runtime-types.js'; // import hobo:runtime/types@0.1.0
export type * as HoboRuntimeWorkflow010 from './interfaces/hobo-runtime-workflow.js'; // import hobo:runtime/workflow@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
