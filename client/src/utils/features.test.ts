import { afterEach, describe, expect, it } from 'vitest';
import { useAuthStore } from '../stores/authStore';
import { isFeatureOn } from './features';

afterEach(() => useAuthStore.setState({ user: null }));

describe('isFeatureOn', () => {
  it('is off without a user or when the server omits the flag', () => {
    expect(isFeatureOn('memory')).toBe(false);
    useAuthStore.setState({
      user: { id: '1', email: 'a@b.c', name: 'A', authProviders: ['password'] },
    });
    expect(isFeatureOn('memory')).toBe(false);
  });

  it('follows the flags the server sent for this user', () => {
    useAuthStore.setState({
      user: {
        id: '1',
        email: 'a@b.c',
        name: 'A',
        authProviders: ['password'],
        features: { memory: true, recap: false },
      },
    });
    expect(isFeatureOn('memory')).toBe(true);
    expect(isFeatureOn('recap')).toBe(false);
  });
});
