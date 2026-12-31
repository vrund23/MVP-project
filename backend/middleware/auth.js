const User = require('../models/User');
const sessions = require('../services/sessionService');
const { verifyToken } = require('../config/auth');

function unauthorized(res, invalid) {
  res.set('WWW-Authenticate', invalid ? 'Bearer realm="api", error="invalid_token"' : 'Bearer realm="api"');
  return res.status(401).json({
    success: false,
    message: invalid ? 'Session invalid or expired. Please sign in again.' : 'Authentication required.',
  });
}

exports.protect = async (req, res, next) => {
  const header = req.get('Authorization');
  const match = /^Bearer +([^\s,]+)$/i.exec(header);
  const claims = match && verifyToken(match[1]);
  if (!claims) return unauthorized(res, Boolean(header));

  // Deleted accounts and role changes invalidate an existing session immediately.
  // Let database errors reach the error handler so an outage doesn't log people out.
  const user = await User.findById(claims.id, 'role name email phone createdAt updatedAt authVersion').lean();
  if (!user || user.role !== claims.role) return unauthorized(res, true);
  if (!await sessions.active(claims, user)) return unauthorized(res, true);
  req.sessionId = claims.sid;
  req.user = { ...user, id: String(user._id) };
  // Only the verified account can populate context. Authorization still uses req.user.
  if (req.context) req.context.actor = { id: req.user.id, role: req.user.role };
  next();
};

exports.authorize = (...roles) => (req, res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return res.status(403).json({ success: false, message: 'Permission denied.' });
  }
  next();
};
