// world hobo:evidence/evidence-guest@0.1.0
export type * as HoboEvidenceEvidence010 from './interfaces/hobo-evidence-evidence.js'; // import hobo:evidence/evidence@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
