import { streamChat } from '../services/llmService';

/** One complete reply from the real provider chain (no streaming consumer). */
export async function complete(
  systemPrompt: string,
  messages: { role: 'user' | 'assistant'; content: string }[],
  opts: { maxTokens?: number; latencyMode?: boolean } = {},
): Promise<string> {
  return streamChat({
    systemPrompt,
    messages,
    maxTokens: opts.maxTokens ?? 600,
    latencyMode: opts.latencyMode,
  });
}

/** Pull the first JSON object out of a model reply (tolerates code fences and prose). */
export function parseJsonObject<T = Record<string, unknown>>(text: string): T | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

/**
 * Ask the judge model for a JSON verdict. Retries once on unparseable output;
 * returns null if the judge still won't answer in JSON (counted as a failure
 * by callers, never silently as a pass).
 */
export async function judge<T>(instructions: string, material: string): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await complete(
      'You are a strict evaluator. Answer with one JSON object only, no prose, no code fences.',
      [{ role: 'user', content: `${instructions}\n\n---\n${material}` }],
      { maxTokens: 800 },
    );
    const parsed = parseJsonObject<T>(reply);
    if (parsed) return parsed;
  }
  return null;
}

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
