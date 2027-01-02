'use strict';

const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { testDatabase } = require('./database');

// A fresh local database, random keys and simulated external providers only.
module.exports = async function storeFixture(t) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Use the test environment preload.');
  const uri = await testDatabase(t);
  Object.assign(process.env, {
    JWT_SECRET: randomUUID(), RAZORPAY_KEY_ID: 'fixture', RAZORPAY_KEY_SECRET: randomUUID(),
    EMAIL_USER: 'sender@example.test', EMAIL_PASS: 'fixture',
  });
  const emails = require('../services/emailService');
  for (const method of Object.keys(emails)) t.mock.method(emails, method, async () => true);
  const gateway = t.mock.method(require('../config/razorpay').orders, 'create',
    async options => ({ ...options, id: 'order_' + randomUUID().replaceAll('-', '') }));
  const User = require('../models/User');
  const Session = require('../models/Session');
  const Order = require('../models/Order');
  const Product = require('../models/Product');
  const Job = require('../models/Job');
  await Promise.all([User, Session, Order, Product, Job].map(model => model.init()));
  async function account(role) {
    const user = await User.create({ name: role, role, email: role + '@example.test', password: randomUUID() });
    const session = await Session.create({
      user: user._id, role, version: 0, refreshHash: randomUUID(),
      deadline: new Date(Date.now() + 120000), expiresAt: new Date(Date.now() + 120000),
    });
    return { id: user._id, token: require('../config/auth').issueToken(user, session.id) };
  }
  const [owner, buyer] = await Promise.all([account('owner'), account('customer')]);
  const cake = require('../data/catalog.json')[0];
  const products = await Product.insertMany(Array.from({ length: 52 }, (_, i) => ({
    ...cake, title: 'Cake [' + i + ']', isAvailable: i !== 0,
  })));
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api';
  return { uri, base, owner, buyer, products, emails, gateway, Order, Product, Job, User };
};
