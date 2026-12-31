'use strict';

const path = require('node:path');
const dotenv = require('dotenv');
const { validEmail } = require('../validation');

// Only entry points load a file. Hosting environment variables always take precedence.
function loadEnvironment(env = process.env, file = path.join(__dirname, '..', '.env')) {
  const { error } = dotenv.config({ path: file, processEnv: env, override: false, quiet: true });
  if (error && error.code !== 'ENOENT') fail('ENV_FILE_UNREADABLE');
}

class ConfigurationError extends Error {}

function fail(code) {
  // Never include a value or a parser exception in a configuration error.
  throw Object.assign(new ConfigurationError(code), { code });
}

function portNumber(value, name, min) {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > 65535) fail('INVALID_' + name);
  return Number(value);
}

// Render's internal network and Cloudflare's published reverse proxy ranges.
// Review against https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6.
const renderProxies = [
  'loopback', 'uniquelocal',
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
  '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];

function httpConfig(env = process.env) {
  const mode = env.NODE_ENV ?? 'development';
  if (!['development', 'test', 'production'].includes(mode)) fail('INVALID_NODE_ENV');
  const production = mode === 'production';
  if ((env.RENDER === 'true' || env.STORE_ENV) && !production) fail('REQUIRE_PRODUCTION_NODE_ENV');
  const allowedOrigins = new Set(production ? [] : ['http://localhost:3000', 'http://localhost:5173']);
  const origin = env.FRONTEND_URL;
  if (!origin && production) fail('MISSING_FRONTEND_URL');
  if (origin) {
    const url = URL.parse(origin);
    if (!url || !/^https?:\/\/[^/\\@?#*\s\x00-\x1f]+\/?$/i.test(origin) ||
        (production && (url.protocol !== 'https:' ||
          /(^|\.)localhost\.?$|^127\.|^0\.0\.0\.0$|^\[::1\]$/i.test(url.hostname)))) fail('INVALID_FRONTEND_URL');
    allowedOrigins.add(url.origin);
  }
  // Port zero lets the OS allocate an available TCP port for local tests.
  const renderWeb = env.RENDER === 'true' && env.RENDER_SERVICE_TYPE === 'web';
  return {
    port: portNumber(env.PORT ?? '5000', 'PORT', 0),
    allowedOrigins,
    trustProxy: renderWeb ? renderProxies : false,
  };
}

function databaseUri(uri = process.env.MONGODB_URI) {
  if (!uri?.trim()) fail('MISSING_MONGODB_URI');
  if (!/^mongodb(?:\+srv)?:\/\/[^/\s?#][^\s]*$/.test(uri)) fail('INVALID_MONGODB_URI');
  return uri;
}

function jwtSecret(env = process.env) {
  const secret = env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret.trim()) < 32) fail('INVALID_JWT_SECRET');
  return secret;
}

function ownerSecret(env = process.env) {
  const secret = env.OWNER_REGISTER_SECRET;
  if (!secret || Buffer.byteLength(secret.trim()) < 32 || secret === env.JWT_SECRET) return null;
  return secret;
}

// Optional integrations must have the whole credential set before creating a client.
function razorpayConfig(env = process.env) {
  const { RAZORPAY_KEY_ID: key_id, RAZORPAY_KEY_SECRET: key_secret } = env;
  if (!key_id || !key_secret || /\s/.test(key_id) || /\s/.test(key_secret)) return null;
  return { key_id, key_secret };
}

function webhookSecret(env = process.env) {
  const secret = env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || secret.length < 32 || /\s/.test(secret) ||
      [env.RAZORPAY_KEY_ID, env.RAZORPAY_KEY_SECRET, env.JWT_SECRET, env.OWNER_REGISTER_SECRET].includes(secret)) {
    return null;
  }
  return secret;
}

function cloudinaryConfig(env = process.env) {
  const { CLOUDINARY_CLOUD_NAME: cloud_name, CLOUDINARY_API_KEY: api_key, CLOUDINARY_API_SECRET: api_secret } = env;
  if (!cloud_name || !/^[a-z\d_-]+$/i.test(cloud_name) ||
      !api_key || !api_secret || /\s/.test(api_key) || /\s/.test(api_secret)) return null;
  return { cloud_name, api_key, api_secret };
}

function mailConfig(env = process.env) {
  const provider = env.EMAIL_PROVIDER || 'smtp';
  if (!['smtp', 'resend', 'gmail'].includes(provider)) fail('INVALID_EMAIL_PROVIDER');
  const { EMAIL_USER: user, EMAIL_PASS: pass } = env;
  if (provider === 'gmail') {
    const gmail = {
      client_id: env.GMAIL_CLIENT_ID, client_secret: env.GMAIL_CLIENT_SECRET,
      refresh_token: env.GMAIL_REFRESH_TOKEN,
    };
    if (Object.values(gmail).some(value => !value || /[^!-~]/.test(value))) return null;
    if (!validEmail(user)) fail('INVALID_EMAIL_USER');
    const kitchen = env.KITCHEN_NOTIFICATION_EMAIL || user;
    if (!validEmail(kitchen)) fail('INVALID_KITCHEN_NOTIFICATION_EMAIL');
    return { gmail, from: user, kitchen };
  }
  if (provider === 'resend') {
    const key = env.RESEND_API_KEY;
    if (!key?.trim()) return null;
    if (/[^!-~]/.test(key)) fail('INVALID_RESEND_API_KEY');
    return { ...mailAddresses(env), resendKey: key };
  }
  const port = portNumber(env.EMAIL_PORT || '587', 'EMAIL_PORT', 1);
  if (!user?.trim() || !pass?.trim()) return null;
  const host = env.EMAIL_HOST || 'smtp.gmail.com';
  if (!/^[a-z\d-]+(?:\.[a-z\d-]+)*$/i.test(host)) fail('INVALID_EMAIL_HOST');
  if (!validEmail(user)) fail('INVALID_EMAIL_USER');
  return {
    ...mailAddresses(env, user),
    transport: { host, port, secure: port === 465, requireTLS: port !== 465, auth: { user, pass } },
  };
}

function mailAddresses(env, user) {
  const from = env.EMAIL_FROM || user;
  const kitchen = env.KITCHEN_NOTIFICATION_EMAIL || user;
  const namedSender = /^[^<>@,;:\x00-\x1f\x7f]+<([^<>]+)>$/.exec(from);
  if (!validEmail(namedSender?.[1] ?? from)) fail('INVALID_EMAIL_FROM');
  if (!validEmail(kitchen)) fail('INVALID_KITCHEN_NOTIFICATION_EMAIL');
  return { from, kitchen };
}

// NODE_ENV controls runtime defaults. STORE_ENV binds hosted credentials to
// the intended data set. Never infer a production target from payment keys.
function checkDeployment(env, options) {
  const secrets = [env.JWT_SECRET, env.MFA_ENCRYPTION_KEY, env.OWNER_REGISTER_SECRET, env.RAZORPAY_KEY_SECRET,
    env.RAZORPAY_WEBHOOK_SECRET, env.CLOUDINARY_API_SECRET, env.GMAIL_CLIENT_SECRET,
    env.GMAIL_REFRESH_TOKEN, env.EMAIL_PASS, env.RESEND_API_KEY].filter(Boolean);
  if (new Set(secrets).size !== secrets.length) fail('REUSED_SECRET');
  if (env.NODE_ENV !== 'production') {
    if (/^rzp_live_/i.test(env.RAZORPAY_KEY_ID || '')) fail('PAYMENT_MODE_MISMATCH');
    return;
  }
  checkAtlasTarget(env, options);
  const staging = env.STORE_ENV === 'staging';
  if (env.RAZORPAY_KEY_ID || env.RAZORPAY_KEY_SECRET || env.RAZORPAY_WEBHOOK_SECRET) {
    if (!razorpayConfig(env) || !webhookSecret(env)) fail('INCOMPLETE_PAYMENT_SETTINGS');
    if (!(staging ? /^rzp_test_[a-zA-Z0-9]+$/ : /^rzp_live_[a-zA-Z0-9]+$/).test(env.RAZORPAY_KEY_ID)) {
      fail('PAYMENT_MODE_MISMATCH');
    }
  }
}

function checkAtlasTarget(env, options) {
  if (!['staging', 'production'].includes(env.STORE_ENV)) fail('INVALID_STORE_ENV');
  const staging = env.STORE_ENV === 'staging';
  const name = options.dbName;
  if (!name || name !== env.EXPECTED_DB_NAME || /^(admin|config|local|test)$/i.test(name) ||
      /^store_test_/i.test(name) || staging !== /_staging$/i.test(name)) fail('DATABASE_TARGET_MISMATCH');
  if (!options.srvHost?.toLowerCase().endsWith('.mongodb.net') || !options.credentials?.username ||
      !options.credentials.password ||
      !options.tls || options.rejectUnauthorized === false || options.checkServerIdentity ||
      options.tlsInsecure) fail('REQUIRE_SECURE_ATLAS');
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') fail('INSECURE_TLS');
}

function serverConfig(env = process.env) {
  const http = httpConfig(env);
  if (!['internal', 'external'].includes(env.JOB_WORKER ?? 'internal')) fail('INVALID_JOB_WORKER');
  const logLevel = env.LOG_LEVEL ?? 'info';
  if (!['info', 'warn', 'error'].includes(logLevel)) fail('INVALID_LOG_LEVEL');
  jwtSecret(env);
  if (env.OWNER_REGISTER_SECRET && !ownerSecret(env)) fail('INVALID_OWNER_REGISTER_SECRET');
  const uri = databaseUri(env.MONGODB_URI ?? '');
  // Parse hosts, ports and driver options locally. No DNS or connection until connect().
  const { MongoClient } = require('mongoose').mongo;
  let options;
  try {
    options = new MongoClient(uri).options;
  } catch {
    fail('INVALID_MONGODB_URI');
  }
  checkDeployment(env, options);
  if ((env.MFA_ENCRYPTION_KEY || env.NODE_ENV === 'production') &&
      !/^[a-f0-9]{64}$/.test(env.MFA_ENCRYPTION_KEY || '')) fail('INVALID_MFA_ENCRYPTION_KEY');
  const disabled = [];
  if (!razorpayConfig(env)) disabled.push('online payments');
  else if (!webhookSecret(env)) disabled.push('payment recovery and refund sync');
  if (!cloudinaryConfig(env)) disabled.push('catalog uploads');
  if (!mailConfig(env)) disabled.push('transactional email');
  return { ...http, uri, disabled, logLevel };
}

function checkEnvironment() {
  loadEnvironment();
  return serverConfig();
}

if (require.main === module) {
  try {
    const { disabled } = checkEnvironment();
    if (disabled.length) console.warn('Disabled services due to missing or invalid credentials', disabled.join(', '));
    console.log('Configuration check passed. No services contacted.');
  } catch (error) {
    console.error('Configuration check failed.', error instanceof ConfigurationError ? error.code : 'UNEXPECTED_ERROR');
    process.exitCode = 1;
  }
}

module.exports = {
  ConfigurationError, checkAtlasTarget, loadEnvironment, checkEnvironment, serverConfig, httpConfig, databaseUri, jwtSecret, ownerSecret,
  razorpayConfig, webhookSecret, cloudinaryConfig, mailConfig,
};
