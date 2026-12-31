// models/User.js
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { validEmail, validPhone } = require('../validation');

const userSchema = new mongoose.Schema(
  {
    authVersion: { type: Number, default: 0 },
    mfaSecret: { type: String, select: false },
    lastStep: { type: Number, select: false },
    recoveryHashes: { type: [String], default: undefined, select: false },
    challenge: { type: new mongoose.Schema({
      hash: String, version: Number, until: Date, attempts: Number, pending: String,
    }, { _id: false }), select: false },
    name: {
      type: String,
      required: [true, 'Please enter your name'],
      trim: true
    },
    email: {
      type: String,
      required: [true, 'Please enter an email address'],
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: 254,
      validate: [validEmail, 'Please enter a valid email address']
    },
    password: {
      type: String,
      required: [true, 'Please enter a password'],
      minlength: [6, 'Password must be at least 6 characters long'],
      select: false // Ensures password is never returned in normal database queries
    },
    phone: {
      type: String,
      trim: true,
      default: '',
      validate: [value => !value || validPhone(value), 'Invalid phone number']
    },
    // Defines Role-Based Access Control (RBAC)
    role: {
      type: String,
      enum: ['customer', 'owner'],
      default: 'customer'
    }
  },
  {
    timestamps: true
  }
);

// Enforce one owner even when registrations arrive at the same time.
userSchema.index({ role: 1 }, {
  unique: true, partialFilterExpression: { role: 'owner' }, name: 'one_owner',
});

// 1. Password Hashing Hook: Automatically hashes password before saving to MongoDB
userSchema.pre('save', async function () {
  if (!this.isModified('password')) {
    return;
  }
  if (!this.isNew) {
    this.authVersion = (this.authVersion ?? 0) + 1;
    this.set('challenge', undefined);
    this.markModified('challenge');
  }
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
});

// 2. Custom Method: Compares entered plain-text password with the stored hash during login
userSchema.methods.matchPassword = async function (enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model('User', userSchema);