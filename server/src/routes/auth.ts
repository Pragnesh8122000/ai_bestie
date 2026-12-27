import { Router } from 'express';
import { ZodError } from 'zod';
import passport from 'passport';
import { User } from '../models/User';
import mongoose from 'mongoose';
import { generateToken, setTokenCookie, clearTokenCookie, verifyToken } from '../utils/jwt';
import { revokeSessions } from '../utils/session';
import { catchAsync, AppError } from '../utils/errors';
import { authRateLimiter, requireAuth } from '../middleware/auth';
import { registerSchema, loginSchema, googleLoginSchema } from '../validations/auth';
import { authenticateGoogleCredential } from '../services/googleAuthService';
import { serializeAuthUser } from '../utils/authUser';

const router = Router();

// Helper to format Zod errors
const formatZodError = (error: ZodError) => {
  const fields = error.errors.map((e) => ({
    field: e.path.join('.'),
    message: e.message,
  }));
  return fields;
};

// Register
router.post(
  '/register',
  authRateLimiter,
  catchAsync(async (req, res, next) => {
    let input;
    try {
      input = registerSchema.parse(req.body);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({
          success: false,
          message: 'Validation error',
          errors: formatZodError(error),
        });
        return;
      }
      return next(error);
    }

    const existingUser = await User.findOne({ email: input.email.toLowerCase() });
    if (existingUser) {
      throw new AppError('Email already registered', 409);
    }

    const user = await User.create({
      email: input.email.toLowerCase(),
      password: input.password,
      name: input.name,
      authProviders: ['password'],
    });

    const token = generateToken(user.id, user.tokenVersion ?? 0);
    setTokenCookie(res, token);

    res.status(201).json({
      success: true,
      data: {
        user: serializeAuthUser(user),
      },
    });
  }),
);

// Login
router.post(
  '/login',
  authRateLimiter,
  catchAsync(async (req, res, next) => {
    try {
      loginSchema.parse(req.body);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({
          success: false,
          message: 'Validation error',
          errors: formatZodError(error),
        });
        return;
      }
      return next(error);
    }

    passport.authenticate('local', { session: false }, (err: any, user: any, info: any) => {
      if (err) return next(err);
      if (!user) {
        return next(new AppError(info?.message || 'Authentication failed', 401));
      }

      const token = generateToken(user.id, user.tokenVersion ?? 0);
      setTokenCookie(res, token);

      res.json({
        success: true,
        data: {
          user: serializeAuthUser(user),
        },
      });
    })(req, res, next);
  }),
);

// Google Identity Services ID-token login. The browser-provided credential is
// never decoded or trusted here; googleAuthService verifies it against the
// configured Web client ID before resolving or creating a local account.
router.post(
  '/google',
  authRateLimiter,
  catchAsync(async (req, res, next) => {
    let input;
    try {
      input = googleLoginSchema.parse(req.body);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({
          success: false,
          message: 'Validation error',
          errors: formatZodError(error),
        });
        return;
      }
      return next(error);
    }

    const user = await authenticateGoogleCredential(input.credential);
    const token = generateToken(user.id, user.tokenVersion ?? 0);
    setTokenCookie(res, token);

    res.json({
      success: true,
      data: { user: serializeAuthUser(user) },
    });
  }),
);

// Logout
router.post(
  '/logout',
  authRateLimiter,
  catchAsync(async (req, res) => {
    // Revoke the token server-side too, not just the cookie (F-014). An
    // invalid or missing token still logs out locally.
    const decoded = req.cookies?.token ? verifyToken(req.cookies.token) : null;
    if (decoded && mongoose.isValidObjectId(decoded.id)) await revokeSessions(decoded.id);
    clearTokenCookie(res);
    res.json({ success: true, message: 'Logged out successfully' });
  }),
);

// Get current user
router.get(
  '/me',
  requireAuth,
  catchAsync(async (req, res) => {
    const user = await User.findById(req.userId);
    if (!user) {
      throw new AppError('User not found', 404);
    }

    res.json({
      success: true,
      data: {
        user: serializeAuthUser(user),
      },
    });
  }),
);

export default router;
