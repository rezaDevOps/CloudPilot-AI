/**
 * `@cloudpilot/kernel/testing` — shared port conformance suites.
 *
 * Every adapter for a port runs the same suite, which is what makes "swapping
 * an implementation changes no business logic" a tested claim rather than a
 * design aspiration.
 */
export {
  runCachePortConformance,
  runEventBusPortConformance,
  runMemoryPortConformance,
  runSchedulerPortConformance,
  runStoragePortConformance,
  runVectorStorePortConformance,
} from './conformance.js';

export { createTestHarness } from './context.js';
export type { TestContextOptions, TestHarness } from './context.js';
