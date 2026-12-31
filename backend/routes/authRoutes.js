// routes/authRoutes.js
const express = require('express');
const router = express.Router();
const { authLimiter } = require('../middleware/rateLimiter');
const { requireJson, methodNotAllowed } = require('../middleware/http');
const { register, login, getMe } = require('../controllers/authController');
const { protect } = require('../middleware/auth');

const sessions = require('../services/sessionService');
const mfa = require('../services/ownerMfa');

router.get('/csrf', sessions.csrf);
router.post('/refresh', requireJson, sessions.refresh);
router.post('/logout', requireJson, sessions.logout);
router.post('/logout-all', protect, requireJson, sessions.logoutAll);
router.post('/mfa', authLimiter, requireJson, mfa.verify);
router.all('/csrf', methodNotAllowed('GET'));
router.all(['/refresh', '/logout', '/logout-all', '/mfa'], methodNotAllowed('POST'));

router.post('/register', authLimiter, requireJson, register);
router.post('/login', authLimiter, requireJson, login);
router.get('/me', protect, getMe);

router.all(['/login', '/register'], methodNotAllowed('POST'));
router.all('/me', methodNotAllowed('GET'));

module.exports = router;
