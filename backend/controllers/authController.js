const { issueToken, jwtSecret, ownerRegistrationAllowed } = require('../config/auth');
const User = require('../models/User');
const { validEmail, validPhone } = require('../validation');
const { textFields } = require('../serialization');

function signIn(req, user) {
  const token = issueToken(user);
  // Use the saved account for the log context, never a role supplied in the request.
  if (req.context) req.context.actor = { id: String(user._id), role: user.role };
  return token;
}

// @desc    Register new user
// @route   POST /api/auth/register
// @access  Public
exports.register = async (req, res) => {
  const { name, email, password, phone, role, ownerPasscode } = req.body;

  if (![name, email, password].every(value => typeof value === 'string' && value.length > 0)) {
    return res.status(400).json({
      success: false,
      message: 'Name, email, and password are required.'
    });
  }

  if (!textFields(req.body, ['phone', 'role', 'ownerPasscode'])) {
    return res.status(400).json({ success: false, message: 'Invalid registration fields.' });
  }

  if (!name.trim() || !email.trim() || (role !== undefined && !['customer', 'owner'].includes(role))) {
    return res.status(400).json({ success: false, message: 'Invalid registration fields.' });
  }
  if (!validEmail(email.trim())) {
    return res.status(400).json({ success: false, message: 'Enter a valid email address.' });
  }
  if (phone?.trim() && !validPhone(phone)) {
    return res.status(400).json({ success: false, message: 'Enter a 10-digit mobile number, optionally prefixed with +91.' });
  }
  // bcrypt uses only the first 72 bytes. Keep existing accounts able to sign in.
  if (Array.from(password.trim()).length < 12 || Buffer.byteLength(password) > 72) {
    return res.status(400).json({
      success: false, message: 'Use at least 12 characters and at most 72 UTF-8 bytes for your password.',
    });
  }
  if (role === 'owner' && !ownerRegistrationAllowed(ownerPasscode)) {
    return res.status(403).json({ success: false, message: 'Owner registration denied.' });
  }
  jwtSecret(); // Fail before creating an account if signing is unavailable.

  // Check if user already exists
  const userExists = await User.findOne({ email: email.trim().toLowerCase() });
  if (userExists) {
    return res.status(409).json({
      success: false,
      message: 'An account with this email already exists.'
    });
  }

  // 1. Create User in MongoDB
  const user = await User.create({
    name,
    email,
    password,
    phone: phone || '',
    role: role ?? 'customer'
  });

  // 2. Sign Token
  const token = signIn(req, user);

  // 3. Send Success Response
  res.location('/api/auth/me').status(201).json({
    success: true,
    message: 'Account registered successfully.',
    token,
    user: {
      id: user._id,
      name: user.name,
      email: user.email,
      role: user.role
    }
  });
};

// @desc    Authenticate user & return token
// @route   POST /api/auth/login
// @access  Public
exports.login = async (req, res) => {
  const { email, password } = req.body;

  if (typeof email !== 'string' || !validEmail(email.trim()) || typeof password !== 'string' || !password) {
    return res.status(400).json({
      success: false,
      message: 'Please provide both email and password.'
    });
  }

  // Find user and explicitly select password
  const user = await User.findOne({ email: email.trim().toLowerCase() }).select('+password');

  if (!user) {
    return res.status(401).json({
      success: false,
      message: 'Invalid email or password credentials.'
    });
  }

  const isMatch = await user.matchPassword(password);
  if (!isMatch) {
    return res.status(401).json({
      success: false,
      message: 'Invalid email or password credentials.'
    });
  }

  // Sign Token
  const token = signIn(req, user);

  res.status(200).json({
    success: true,
    message: 'Login successful.',
    token,
    user: {
      id: user._id,
      name: user.name,
      email: user.email,
      role: user.role
    }
  });
};

// @desc    Get authenticated user profile
// @route   GET /api/auth/me
// @access  Private
exports.getMe = async (req, res) => {
  const user = req.user;
  // Keep _id for existing clients and expose the id field returned by login.
  res.status(200).json({
    success: true,
    user: {
      id: user._id,
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      phone: user.phone,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    }
  });
};