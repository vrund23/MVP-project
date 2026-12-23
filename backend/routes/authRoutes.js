// routes/authRoutes.js
const express = require('express');
const router = express.Router();
const { requireJson, methodNotAllowed } = require('../middleware/http');
const { register, login, getMe } = require('../controllers/authController');
const { protect } = require('../middleware/auth');

router.post('/register', requireJson, register);
router.post('/login', requireJson, login);
router.get('/me', protect, getMe);

router.all(['/login', '/register'], methodNotAllowed('POST'));
router.all('/me', methodNotAllowed('GET'));

module.exports = router;
