import app from './app';
import { config } from './config';
import { connectDatabase, disconnectDatabase } from './config/database';
import { initTts, ttsStatus } from './services/ttsService';
import { activeStreams, drain } from './utils/drain';

let httpServer: ReturnType<typeof app.listen> | null = null;
let shuttingDown = false;

// Render waits 30s after SIGTERM by default; leave headroom under it.
const SHUTDOWN_GRACE_MS = 20_000;

const shutdown = (signal: NodeJS.Signals) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received. Draining ${activeStreams()} reply stream(s)…`);

  // Stop accepting connections; idle keep-alive sockets are closed too, and
  // requests on busy ones get 503 from the draining middleware in app.ts.
  httpServer?.close();
  httpServer?.closeIdleConnections?.();

  void drain(SHUTDOWN_GRACE_MS).then(async (interrupted) => {
    if (interrupted) console.log(`Interrupted ${interrupted} reply stream(s) for restart`);
    // Let the final "restarting" events flush before the process goes away.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await disconnectDatabase().catch(() => {});
    process.exit(0);
  });

  setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS + 3_000).unref();
};

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

const start = async () => {
  try {
    if (!config.llm.geminiApiKey && !config.llm.openrouterApiKey) {
      console.warn('\n⚠️  No LLM key set. Chat will not work.');
      console.warn('   Primary: GEMINI_API_KEY (free, https://aistudio.google.com/apikey)');
      console.warn('   Fallback: OPENROUTER_API_KEY (free, https://openrouter.ai/keys)');
      console.warn('   Paste either/both into /.env or /server/.env\n');
    } else {
      if (config.llm.geminiApiKey) {
        console.log(`Gemini model (primary): ${config.llm.geminiModel}`);
      } else {
        console.log('Gemini: no key — using OpenRouter as primary');
      }
      if (config.llm.openrouterApiKey) {
        console.log(`OpenRouter model (fallback): ${config.llm.openrouterModel}`);
      }
    }

    await connectDatabase();
    httpServer = app.listen(config.port, () => {
      console.log(`Server running on port ${config.port} in ${config.nodeEnv} mode`);
      console.log(`Health check: http://localhost:${config.port}/api/health`);
    });

    // Report TTS readiness once; voice replies fall back to browser
    // speechSynthesis whenever Fish Audio isn't usable.
    if (config.tts.enabled) {
      await initTts();
      const s = ttsStatus();
      if (s.available) {
        console.log(`TTS: Fish Audio (${s.model}) — voice replies ready`);
      } else {
        console.warn(
          `TTS: unavailable — ${s.error}. Voice replies will use browser speechSynthesis.`,
        );
      }
    } else {
      console.log('TTS: disabled (TTS_ENABLED=false) — using browser speechSynthesis');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown startup error';
    console.error(`Server startup failed: ${message}`);
    process.exit(1);
  }
};

start();
