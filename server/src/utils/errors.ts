import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { config } from '../config/index';

export class AppError extends Error {
  statusCode: number;
  isOperational: boolean;
  code?: string;

  constructor(
    message: string,
    statusCode: number = 500,
    isOperational: boolean = true,
    code?: string,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.isOperational = isOperational;
    this.code = code;
    Error.captureStackTrace(this, this.constructor);
  }
}

export const catchAsync = (
  fn: (req: Request, res: Response, next: NextFunction) => Promise<any>,
) => {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
};

export const globalErrorHandler = (
  err: Error | AppError,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void => {
  // A response already under way (audio or SSE) can only be closed.
  if (res.headersSent || res.destroyed) {
    console.error('Error after the response started:', err.name);
    if (!res.writableEnded) res.end();
    return;
  }

  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
    });
    return;
  }

  // Zod validation error (from routes that call schema.parse without a local
  // try/catch). Return 400 with formatted field errors instead of leaking to
  // the default 500 branch.
  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      message: 'Validation error',
      errors: err.errors.map((e) => ({ field: e.path.join('.'), message: e.message })),
    });
    return;
  }

  if ((err as any).type === 'entity.too.large' || (err as any).status === 413) {
    res.status(413).json({
      success: false,
      message: 'Upload is too large.',
      code: 'UPLOAD_TOO_LARGE',
    });
    return;
  }

  // Malformed JSON body (body-parser) or a malformed ObjectId in a route
  // param (Mongoose CastError): client mistakes, not server faults (F-011).
  if ((err as any).type === 'entity.parse.failed') {
    res.status(400).json({ success: false, message: 'Malformed JSON body.', code: 'BAD_JSON' });
    return;
  }
  if (err.name === 'CastError') {
    res.status(400).json({ success: false, message: 'Invalid id.', code: 'BAD_ID' });
    return;
  }

  // Mongoose validation error
  if (err.name === 'ValidationError') {
    res.status(400).json({
      success: false,
      message: 'Validation error',
      errors: (err as any).errors
        ? Object.values((err as any).errors).map((e: any) => e.message)
        : undefined,
    });
    return;
  }

  // Mongoose duplicate key error
  if ((err as any).code === 11000) {
    res.status(409).json({
      success: false,
      message: 'Duplicate key error',
      fields: (err as any).keyPattern ? Object.keys((err as any).keyPattern) : undefined,
    });
    return;
  }

  // JWT errors
  if (err.name === 'JsonWebTokenError') {
    res.status(401).json({ success: false, message: 'Invalid token' });
    return;
  }

  if (err.name === 'TokenExpiredError') {
    res.status(401).json({ success: false, message: 'Token expired' });
    return;
  }

  // Default: internal server error
  console.error('Unhandled error:', err);
  res.status(500).json({
    success: false,
    message: config.nodeEnv === 'production' ? 'Internal server error' : err.message,
  });
};
