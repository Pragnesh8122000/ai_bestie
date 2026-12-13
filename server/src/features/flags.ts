import { createHash } from 'node:crypto';

/**
 * Feature flags for phase-2 bets (audit/PHASE2.md). Every flag is OFF unless
 * the environment turns it on, so shipping code never changes behaviour by
 * itself, and each bet can be rolled back alone without a deploy of code:
 *
 *   FEATURES=memory,checkins          on for everyone
 *   FEATURE_PERCENT_MEMORY=20         on for a stable 20% of users (hash of user id)
 *   FEATURE_USERS_MEMORY=<id>,<id>    on for these users (dogfooding)
 *   FEATURES_OFF=memory               kill switch: off for everyone, wins over all above
 *
 * Read per call (not cached at boot) so tests and operators see changes on the
 * next request after a restart-free env reload where the host supports it.
 */
export const FEATURE_FLAGS = [
  'memory',
  'checkins',
  'recap',
  'personaCreation',
  'voicePicker',
  'emotionVoice',
  'voiceNotes',
  'memoryJournal',
] as const;

export type FeatureFlag = (typeof FEATURE_FLAGS)[number];
export type FeatureSet = Record<FeatureFlag, boolean>;

const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);

const envKey = (flag: FeatureFlag) => flag.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();

/** Stable 0-99 bucket for a user and flag (different flags get independent cohorts). */
export function bucket(userId: string, flag: FeatureFlag): number {
  const digest = createHash('sha256').update(`${flag}:${userId}`).digest();
  return digest.readUInt32BE(0) % 100;
}

export function isFeatureEnabled(
  flag: FeatureFlag,
  userId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const lower = flag.toLowerCase();
  if (list(env.FEATURES_OFF).includes(lower)) return false;
  if (list(env.FEATURES).includes(lower)) return true;
  if (!userId) return false;
  const key = envKey(flag);
  if (list(env[`FEATURE_USERS_${key}`]).includes(userId.toLowerCase())) return true;
  const percent = Number(env[`FEATURE_PERCENT_${key}`]);
  return Number.isFinite(percent) && percent > 0 && bucket(userId, flag) < Math.min(100, percent);
}

export function featuresFor(
  userId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): FeatureSet {
  return Object.fromEntries(
    FEATURE_FLAGS.map((flag) => [flag, isFeatureEnabled(flag, userId, env)]),
  ) as FeatureSet;
}
