'use strict';
/** Vercel serverless entry: all /api/* traffic is rewritten here
 * (see vercel.json); public/ is served as static files by the platform.
 * Requires DATABASE_URL (Neon Postgres) in production — see .env.example. */
module.exports = require('../src/server').handler;
