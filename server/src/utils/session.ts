import mongoose from 'mongoose';
import { User } from '../models/User';

/**
 * Session validity for requireAuth (audit F-014): the user must still exist
 * and the token's version must match the user's tokenVersion, which logout
 * bumps. Cached briefly so most requests skip the database.
 */
const TTL_MS = 60_000;
const MAX_ENTRIES = 5_000;
const cache = new Map<string, { version: number | null; at: number }>();

async function currentVersion(userId: string): Promise<number | null> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.version;
  const user = await User.findById(userId).select('tokenVersion').lean();
  const version = user ? (user.tokenVersion ?? 0) : null;
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(userId, { version, at: Date.now() });
  return version;
}

export async function isSessionValid(userId: string, version: number): Promise<boolean> {
  if (!mongoose.isValidObjectId(userId)) return false;
  const current = await currentVersion(userId);
  return current !== null && current === version;
}

/** Revoke every token issued so far for this user (logout). */
export async function revokeSessions(userId: string): Promise<void> {
  const user = await User.findByIdAndUpdate(
    userId,
    { $inc: { tokenVersion: 1 } },
    { new: true, projection: { tokenVersion: 1 } },
  ).lean();
  cache.set(userId, { version: user ? (user.tokenVersion ?? 0) : null, at: Date.now() });
}

/** Drop the cached version after another write has already changed it. */
export function forgetSession(userId: string): void {
  cache.delete(userId);
}

export function clearSessionCacheForTests(): void {
  cache.clear();
}
