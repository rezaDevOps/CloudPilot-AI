import {
  runCachePortConformance,
  runEventBusPortConformance,
  runMemoryPortConformance,
  runSchedulerPortConformance,
  runStoragePortConformance,
  runVectorStorePortConformance,
} from '../../testing/conformance.js';
import { InMemoryAgentMemory, InMemoryVectorStore } from './ai.js';
import { InMemoryCache, InMemoryStorage } from './data.js';
import { InProcessEventBus } from './messaging.js';
import { InMemoryScheduler } from './scheduling.js';

// Every in-memory adapter is held to the same contract a production adapter
// will be. When the DynamoDB StoragePort lands it runs these exact assertions.
runStoragePortConformance('InMemoryStorage', () => new InMemoryStorage());
runCachePortConformance('InMemoryCache', () => new InMemoryCache());
runEventBusPortConformance('InProcessEventBus', () => new InProcessEventBus());
runSchedulerPortConformance('InMemoryScheduler', () => new InMemoryScheduler());
runVectorStorePortConformance('InMemoryVectorStore', () => new InMemoryVectorStore());
runMemoryPortConformance('InMemoryAgentMemory', () => new InMemoryAgentMemory());
