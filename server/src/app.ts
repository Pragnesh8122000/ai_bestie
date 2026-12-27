import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import passport from 'passport';
import path from 'path';
import { config } from './config';
import { globalErrorHandler } from './utils/errors';
import authRoutes from './routes/auth';
import avatarRoutes from './routes/avatars';
import personaRoutes from './routes/personas';
import conversationRoutes from './routes/conversations';
import ttsRoutes from './routes/tts';
import metricsRoutes from './routes/metrics';
import memoryRoutes from './routes/memories';
import { apiRateLimiter, optionalAuth } from './middleware/auth';
import { isDraining } from './utils/drain';

// Initialize Passport strategies
import './config/passport';

const app = express();

// Behind any reverse proxy (Vercel/Render/Heroku/Nginx) req.ip must reflect the
// real client, otherwise every client collapses into one rate-limit bucket.
app.set('trust proxy', 1);

// Security middleware. Custom CSP (matches docs/deployment.md): the browser
// only connects to its own origin (LLM calls are server-side), and voice
// replies play audio fetched from /api/tts via blob: URLs, so media-src needs
// 'self' + blob:. crossOriginEmbedderPolicy is off so blob audio plays.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        connectSrc: ["'self'", 'https://accounts.google.com/gsi/'],
        frameSrc: ["'self'", 'https://accounts.google.com/gsi/'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        scriptSrc: ["'self'", 'https://accounts.google.com/gsi/client'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://accounts.google.com/gsi/style'],
      },
    },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    crossOriginEmbedderPolicy: false,
  }),
);
app.use(
  cors({
    origin: config.client.url,
    credentials: true,
  }),
);
// During a deploy drain, refuse new work on still-open keep-alive sockets
// so the client retries against the new instance (F-013).
app.use((_req, res, next) => {
  if (!isDraining()) return next();
  res.set('Connection', 'close').set('Retry-After', '2');
  res.status(503).json({
    success: false,
    message: 'Restarting for an update. Please try again.',
    code: 'SERVER_RESTARTING',
  });
});
// Room for the longest allowed message (10,000 characters) in any script.
app.use(express.json({ limit: '64kb' }));
app.use(cookieParser());
app.use(passport.initialize());

// Serve static assets (avatar images) - resolve relative to this file so it
// works regardless of the process's cwd (differs between `npm run dev -w
// server`, the root workspace script, and the built dist/ output).
const publicDir = path.resolve(__dirname, '../public/avatars');
app.use('/avatars', express.static(publicDir));

// Health check (before the global /api limiter so it's not rate-limited)
// /api/health is Render's liveness probe (render.yaml healthCheckPath): it
// stays 200 so a Mongo blip does not make Render restart or block deploys,
// but reports the DB state. /api/health/ready is for uptime monitors: 503
// while MongoDB is unreachable, so an outage is not shown green (F-010).
const dbState = () => (mongoose.connection.readyState === 1 ? 'ok' : 'down');
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', db: dbState(), timestamp: new Date().toISOString() });
});
app.get('/api/health/ready', (_req, res) => {
  const db = dbState();
  res
    .status(db === 'ok' ? 200 : 503)
    .json({ status: db === 'ok' ? 'ok' : 'degraded', db, timestamp: new Date().toISOString() });
});

// TTS endpoint is mounted before the global /api rate limiter: a voice reply
// is several sentences in quick succession and would blow the 10/10s global
// ceiling. Only ttsRateLimiter (mounted inside the router) applies.
app.use('/api/tts', ttsRoutes);
app.use('/api/metrics', metricsRoutes);

// Generic limiter for /api routes. Generation is explicitly skipped and has
// one authoritative per-user limiter inside the conversation router.
// Identify the user (if signed in) first, so the limiter keys on the user,
// not on an IP that many users can share (audit F-005).
app.use('/api', optionalAuth, apiRateLimiter);

// API routes
app.use('/api/auth', authRoutes);
app.use('/api/avatars', avatarRoutes);
app.use('/api/personas', personaRoutes);
app.use('/api/conversations', conversationRoutes);
app.use('/api/memories', memoryRoutes);

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

// Global error handler
app.use(globalErrorHandler);

export default app;
