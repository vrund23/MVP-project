const User = require('../models/User');
const { issueToken } = require('../config/auth');

const users = {
  customer: { _id: '0123456789abcdef01234567', role: 'customer', name: 'Buyer' },
  owner: { _id: '1123456789abcdef01234567', role: 'owner', name: 'Owner' },
  other: { _id: '2123456789abcdef01234567', role: 'customer', name: 'Other' },
};

function mockAccounts(mock) {
  mock.method(require('../services/sessionService'), 'active', async () => true);
  mock.method(User, 'findById', id => ({
    lean: async () => Object.values(users).find(user => user._id === id),
  }));
  return Object.fromEntries(Object.entries(users).map(([key, user]) => [key, issueToken(user, user._id)]));
}

module.exports = { users, mockAccounts };
