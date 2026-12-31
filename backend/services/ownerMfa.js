'use strict';

const { createCipheriv, createDecipheriv, randomBytes, createHash } = require('node:crypto');
const { TOTP, Secret } = require('otpauth');
const User = require('../models/User');
const { ownerRegistrationAllowed } = require('../config/auth');
const sessions = require('./sessionService');
const ServiceError = require('./ServiceError');

function key() {
  if (!/^[a-f0-9]{64}$/.test(process.env.MFA_ENCRYPTION_KEY || '')) {
    throw new ServiceError(503, 'Owner verification is unavailable.');
  }
  return Buffer.from(process.env.MFA_ENCRYPTION_KEY, 'hex');
}

const hash = value => createHash('sha256').update(value).digest('hex');
const binding = id => Buffer.from('owner-totp:v1:' + id);

function seal(id, secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(binding(id));
  const body = Buffer.concat([cipher.update(secret, 'ascii'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

function open(id, envelope) {
  const data = Buffer.from(envelope, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
  cipher.setAAD(binding(id));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('ascii');
}

const denied = () => new ServiceError(401, 'Invalid or expired code. Try a fresh code or sign in again.');

exports.begin = async (req, res, user) => {
  key();
  const setup = !user.mfaSecret;
  // Existing accounts must also prove possession of the enrollment passcode.
  if (setup && !ownerRegistrationAllowed(req.body.ownerPasscode)) {
    if (req.body.ownerPasscode) throw new ServiceError(403, 'Owner setup denied.');
    return res.json({ success: true, needsPasscode: true });
  }
  const challengeId = randomBytes(32).toString('base64url');
  const setupKey = setup ? new Secret({ size: 20 }).base32 : undefined;
  const result = await User.updateOne({
    _id: user._id, role: 'owner', password: user.password,
    mfaSecret: setup ? null : user.mfaSecret,
  }, { $set: { challenge: {
    hash: hash(challengeId), version: user.authVersion ?? 0, until: new Date(Date.now() + 5 * 60_000),
    attempts: 0, pending: setup ? seal(user._id, setupKey) : undefined,
  } } });
  if (!result.matchedCount) throw denied();
  return res.json({ success: true, challengeId, setupKey });
};

exports.verify = async (req, res) => {
  const { challengeId, code } = req.body;
  if (typeof challengeId !== 'string' || !/^[\w-]{43}$/.test(challengeId) ||
      typeof code !== 'string' || !/^(?:\d{6}|[a-f0-9]{32})$/.test(code)) throw denied();

  const match = { role: 'owner', 'challenge.hash': hash(challengeId), 'challenge.until': { $gt: new Date() } };
  const owner = await User.findOneAndUpdate({ ...match, 'challenge.attempts': { $lt: 5 } },
    { $inc: { 'challenge.attempts': 1 } }, { returnDocument: 'after' })
    .select('+challenge +mfaSecret').lean();
  if (!owner || owner.challenge.version !== (owner.authVersion ?? 0)) throw denied();

  const update = { $unset: { challenge: 1 } };
  let recoveryCodes;
  if (code.length === 32) {
    if (!owner.mfaSecret) throw denied();
    match.recoveryHashes = hash(code);
    update.$pull = { recoveryHashes: hash(code) };
  } else {
    const envelope = owner.mfaSecret || owner.challenge.pending;
    if (!envelope) throw denied();
    const totp = new TOTP({ secret: Secret.fromBase32(open(owner._id, envelope)), period: 30, digits: 6 });
    const timestamp = Date.now();
    const offset = totp.validate({ token: code, timestamp, window: 1 });
    if (offset === null) throw denied();
    const step = Math.floor(timestamp / 30000) + offset;
    match.$or = [{ lastStep: null }, { lastStep: { $lt: step } }];
    update.$set = { lastStep: step };
    if (!owner.mfaSecret) {
      match.mfaSecret = null;
      recoveryCodes = Array.from({ length: 8 }, () => randomBytes(16).toString('hex'));
      update.$set.mfaSecret = envelope;
      update.$set.recoveryHashes = recoveryCodes.map(hash);
    }
  }
  // Compare and consume the challenge and factor in a single write.
  match._id = owner._id;
  match.authVersion = owner.authVersion ?? null;
  match['challenge.until'].$gt = new Date();
  if (!(await User.updateOne(match, update)).matchedCount) throw denied();
  return sessions.start(req, res, owner, { recoveryCodes });
};
