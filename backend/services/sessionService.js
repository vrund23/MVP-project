'use strict';

const { randomBytes, createHmac, timingSafeEqual } = require('node:crypto');
const { jwtSecret, issueToken, lifetimeSeconds } = require('../config/auth');
const { razorpayConfig, cloudinaryConfig, mailConfig } = require('../config/environment');
const Session = require('../models/Session');
const User = require('../models/User');
const ServiceError = require('./ServiceError');

const minute = 60_000;
const idle = () => new Date(Date.now() + 30 * minute);
const fresh = () => randomBytes(32).toString('base64url');
const digest = (purpose, token) => createHmac('sha256', jwtSecret())
  .update([purpose, process.env.STORE_ENV || 'local', token].join(':')).digest('hex');
const hosted = () => process.env.NODE_ENV === 'production';
const cookieName = () => hosted() ? '__Host-mcc_refresh' : 'mcc_refresh';
const options = () => ({ httpOnly: true, secure: hosted(), sameSite: 'strict', path: '/' });

function readCookie(req) {
  const prefix = cookieName() + '=';
  const values = (req.get('Cookie') || '').split(';').map(v => v.trim()).filter(v => v.startsWith(prefix));
  const token = values.length === 1 && values[0].slice(prefix.length);
  if (!token || !/^[\w-]{43}$/.test(token)) throw expired();
  return token;
}

function expired() {
  return new ServiceError(401, 'Session expired. Please sign in again.');
}

// Only these endpoints accept cookie authentication. The application's
// existing catalog, checkout and owner routes continue to require Bearer.
exports.csrf = (req, res) => {
  res.json({ success: true, csrf: digest('csrf', readCookie(req)) });
};

function verifiedHash(req) {
  const token = readCookie(req);
  const supplied = req.get('X-CSRF-Token');
  // The global CORS middleware checked this Origin against FRONTEND_URL.
  if (!req.get('Origin') || !/^[a-f0-9]{64}$/.test(supplied || '') ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(digest('csrf', token)))) {
    throw new ServiceError(403, 'Invalid session request.');
  }
  return digest('refresh', token);
}

// UI hints only. The API still enforces permissions, prices and provider verification.
exports.capabilities = role => ({
  onlinePayments: Boolean(razorpayConfig()),
  transactionalEmail: Boolean(mailConfig()),
  ...(role === 'owner' && { catalogUploads: Boolean(cloudinaryConfig()) }),
});

function respond(req, res, user, session, refresh, extra) {
  const token = issueToken(user, String(session._id));
  if (req.context) req.context.actor = { id: String(user._id), role: user.role };
  res.cookie(cookieName(), refresh, { ...options(), expires: session.deadline });
  return res.json({
    success: true, token, sessionId: String(session._id),
    expiresIn: lifetimeSeconds(user.role),
    user: { id: user._id, name: user.name, email: user.email, role: user.role,
      capabilities: exports.capabilities(user.role) },
    ...extra,
  });
}

exports.start = async (req, res, user, extra) => {
  const refresh = fresh();
  const deadline = new Date(Date.now() + (user.role === 'owner' ? 12 : 30 * 24) * 60 * minute);
  const session = await Session.create({
    user: user._id, role: user.role, version: user.authVersion ?? 0,
    refreshHash: digest('refresh', refresh), deadline,
    expiresAt: user.role === 'owner' ? idle() : deadline,
  });
  return respond(req, res, user, session, refresh, extra);
};

const live = () => ({ deadline: { $gt: new Date() }, expiresAt: { $gt: new Date() } });

exports.active = async (claims, user) => {
  const filter = { _id: claims.sid, user: claims.id, role: claims.role,
    version: user.authVersion ?? 0, ...live() };
  if (claims.role === 'owner') {
    return Session.findOneAndUpdate(filter, { $max: { expiresAt: idle() } }, { projection: { _id: 1 } });
  }
  return Session.exists(filter);
};

exports.refresh = async (req, res) => {
  const refreshHash = verifiedHash(req);
  const current = await Session.findOne({ refreshHash, ...live() }).lean();
  if (!current) throw expired();
  const user = await User.findById(current.user, 'name email role authVersion').lean();
  if (!user || user.role !== current.role || (user.authVersion ?? 0) !== current.version) throw expired();
  const refresh = fresh();
  const update = { $set: { refreshHash: digest('refresh', refresh) } };
  if (current.role === 'owner') update.$max = { expiresAt: idle() };
  // Only one request may spend this refresh credential.
  const result = await Session.updateOne({ _id: current._id, refreshHash, ...live() }, update);
  if (!result.matchedCount) throw expired();
  return respond(req, res, user, current, refresh);
};

exports.logout = async (req, res) => {
  const refreshHash = verifiedHash(req);
  await Session.deleteOne({ refreshHash });
  res.clearCookie(cookieName(), options()).status(204).end();
};

exports.logoutAll = async (req, res) => {
  // Requires a valid bearer token as well as the matching browser session.
  const current = await Session.exists({ _id: req.sessionId, user: req.user.id,
    refreshHash: verifiedHash(req), ...live() });
  if (!current) throw expired();
  await Session.deleteMany({ user: req.user.id });
  res.clearCookie(cookieName(), options()).status(204).end();
};
