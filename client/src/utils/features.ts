import type { FeatureFlag } from '../api/auth';
import { useAuthStore } from '../stores/authStore';

/**
 * Whether a phase-2 feature is on for the signed-in user. The server decides
 * (env flags, cohorts, kill switch) and sends the result with the user, so a
 * flag is off for guests, while loading, and whenever the server omits it.
 */
export function useFeature(flag: FeatureFlag): boolean {
  return useAuthStore((s) => s.user?.features?.[flag] === true);
}

/** Non-React read, for stores and utilities. */
export function isFeatureOn(flag: FeatureFlag): boolean {
  return useAuthStore.getState().user?.features?.[flag] === true;
}
