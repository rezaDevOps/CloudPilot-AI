import { describe, expect, it } from 'vitest';

import { AWS, AZURE, GCP } from './provider.js';

/**
 * Provider ids are public contract: they appear in `CostSeries.metadata`, in
 * metric dimensions and in audit records. Pinning them means a rename is a
 * deliberate breaking change rather than a silent break of every dashboard
 * query and alarm that groups by provider.
 */
describe('provider identifiers', () => {
  it('pins the identifier of each provider', () => {
    expect(AWS).toBe('aws');
    expect(AZURE).toBe('azure');
    expect(GCP).toBe('gcp');
  });

  it('keeps identifiers distinct', () => {
    expect(new Set([AWS, AZURE, GCP]).size).toBe(3);
  });

  it('uses lowercase, metric-dimension-safe values', () => {
    for (const provider of [AWS, AZURE, GCP]) {
      expect(provider).toMatch(/^[a-z][a-z0-9]*$/);
    }
  });
});
