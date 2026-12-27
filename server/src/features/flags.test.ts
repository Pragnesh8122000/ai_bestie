import { describe, expect, it } from 'vitest';
import { bucket, featuresFor, isFeatureEnabled } from './flags';

const user = '65f0c0ffee0000000000abcd';

describe('feature flags', () => {
  it('is off for everyone by default', () => {
    expect(Object.values(featuresFor(user, {})).every((v) => v === false)).toBe(true);
    expect(isFeatureEnabled('memory', undefined, {})).toBe(false);
  });

  it('turns a flag on globally, per user, or for a stable percentage', () => {
    expect(isFeatureEnabled('memory', user, { FEATURES: 'Memory, recap' })).toBe(true);
    expect(
      isFeatureEnabled('personaCreation', user, { FEATURE_USERS_PERSONA_CREATION: user }),
    ).toBe(true);
    expect(isFeatureEnabled('memory', user, { FEATURE_PERCENT_MEMORY: '100' })).toBe(true);
    expect(isFeatureEnabled('memory', user, { FEATURE_PERCENT_MEMORY: '0' })).toBe(false);
  });

  it('puts about the requested share of users in a percentage cohort, stably', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `user-${i}`);
    const on = ids.filter((id) =>
      isFeatureEnabled('checkins', id, { FEATURE_PERCENT_CHECKINS: '20' }),
    );
    expect(on.length / ids.length).toBeGreaterThan(0.16);
    expect(on.length / ids.length).toBeLessThan(0.24);
    expect(bucket('user-7', 'checkins')).toBe(bucket('user-7', 'checkins'));
  });

  it('kill switch wins over every way of turning a flag on', () => {
    const env = {
      FEATURES: 'memory',
      FEATURE_USERS_MEMORY: user,
      FEATURE_PERCENT_MEMORY: '100',
      FEATURES_OFF: 'memory',
    };
    expect(isFeatureEnabled('memory', user, env)).toBe(false);
  });
});
