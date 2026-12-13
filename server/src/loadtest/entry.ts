/**
 * Load-test entry point: `node dist/loadtest/entry.js` (see tests/load/).
 * Production keeps using dist/server.js; this only runs the preflight checks
 * and installs the outbound guard, then starts the real server unchanged.
 * Import order matters: preflight must run before ../server loads config.
 */
import './preflight';
import mongoose from 'mongoose';
import { trackMongoPool } from './guard';

mongoose.connection.once('connected', () => trackMongoPool(mongoose.connection.getClient()));

import '../server';
