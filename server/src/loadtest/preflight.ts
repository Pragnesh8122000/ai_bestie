/**
 * Load-test safety checks, run at import time by ./entry.ts before the server
 * module (and its config) is loaded.
 *
 * Refuses to start unless every provider, database and auth target is a
 * loopback host and every provider key is an obvious fake.
 */
import { installOutboundGuard, isLoopbackHost, startStatsServer, targetHost } from './guard';

function fail(message: string): never {
  console.error(`LOAD TEST REFUSED TO START: ${message}`);
  process.exit(78);
}

if (process.env.LOAD_TEST !== '1') fail('LOAD_TEST=1 is required for this entry point.');
if (process.env.NODE_ENV === 'production')
  fail('NODE_ENV=production is not allowed in load-test mode.');

// Every dependency must be named explicitly and be local (no defaults).
const targets: Record<string, string | undefined> = {
  GEMINI_BASE_URL: process.env.GEMINI_BASE_URL,
  OPENROUTER_BASE_URL: process.env.OPENROUTER_BASE_URL,
  FISH_API_BASE_URL: process.env.FISH_API_BASE_URL,
  MONGODB_URI: process.env.MONGODB_URI,
};
for (const [name, value] of Object.entries(targets)) {
  if (!value?.trim()) fail(`${name} must be set to a local mock/service.`);
  const host = targetHost(value);
  if (!isLoopbackHost(host)) fail(`${name} points at non-local host "${host}".`);
}

// Keys must be visibly fake, so even a leaked request could not authenticate.
const keys = ['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'FISH_API_KEY'];
for (const name of keys) {
  const value = process.env[name] ?? '';
  if (value && !value.startsWith('sk-mock-'))
    fail(`${name} must be empty or start with "sk-mock-".`);
}
if (process.env.GOOGLE_CLIENT_ID?.trim()) fail('GOOGLE_CLIENT_ID must be empty in load-test mode.');

installOutboundGuard();
startStatsServer(Number(process.env.LOADTEST_STATS_PORT) || 3901);

console.log('LOAD TEST PROVIDER MODE: MOCK');
for (const [name, value] of Object.entries(targets)) {
  console.log(
    `  ${name.padEnd(20)} -> ${targetHost(value!)} (${new URL(value!.replace(/^mongodb:/, 'http:')).port || 'default port'})`,
  );
}
