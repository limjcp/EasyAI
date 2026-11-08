import { describe, expect, it } from 'vitest';
import { classifyTier } from './tiers';

describe('classifyTier', () => {
  it('routes phones away from worker install', () => {
    expect(classifyTier({ vramGb: null, ramGb: 8, cores: 8, mobile: true, platform: 'other' })).toBe('phone');
  });
  it('respects the 8 GB RAM floor', () => {
    expect(classifyTier({ vramGb: 8, ramGb: 4, cores: 8, mobile: false, platform: 'windows' })).toBe('below-floor');
  });
  it('maps GPU tiers', () => {
    expect(classifyTier({ vramGb: null, ramGb: 16, cores: 4, mobile: false, platform: 'windows' })).toBe('cpu');
    expect(classifyTier({ vramGb: 4, ramGb: 16, cores: 8, mobile: false, platform: 'windows' })).toBe('entry');
    expect(classifyTier({ vramGb: 8, ramGb: 16, cores: 8, mobile: false, platform: 'windows' })).toBe('standard');
    expect(classifyTier({ vramGb: 12, ramGb: 24, cores: 8, mobile: false, platform: 'windows' })).toBe('large');
    expect(classifyTier({ vramGb: 20, ramGb: 32, cores: 12, mobile: false, platform: 'windows' })).toBe('xl');
    expect(classifyTier({ vramGb: 24, ramGb: 32, cores: 12, mobile: false, platform: 'windows' })).toBe('xl-plus');
  });
});
