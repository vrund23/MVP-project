'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { testDatabase } = require('../test-support/database');

test('cancellation and kitchen updates cannot both claim a confirmed order', async t => {
  await testDatabase(t);
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  const notices = require('../services/notificationService');
  const { createOrder, updateOrderStatus, cancelOrder } = require('../services/orderService');
  await Promise.all([User.init(), Product.init(), Order.init()]);
  const account = await User.create({ name: 'Buyer', email: 'buyer@example.test', password: randomUUID() });
  const buyer = { id: account.id, role: 'customer', email: account.email };
  const owner = { role: 'owner' };
  const cake = require('../data/catalog.json')[0];
  t.mock.method(notices, 'dispatchOrderConfirmationAlerts', () => {});

  for (const winner of ['cancelled', 'in_kitchen']) {
    await t.test(winner + ' commits first', async sub => {
      const status = sub.mock.method(notices, 'dispatchStatusUpdate', () => {});
      const cancelled = sub.mock.method(notices, 'dispatchCancellation', () => {});
      const product = await Product.create({
        ...cake, title: 'Cake ' + winner, variants: [{ ...cake.variants[0], stock: 2 }],
      });
      const stock = async () => (await Product.findById(product.id)).variants[0].stock;
      const { order } = await createOrder(buyer, {
        items: [{ productId: product.id, variantId: product.variants[0].variantId, quantity: 2 }],
        fulfillment: { method: 'pickup', timeSlot: 'afternoon_14_17', deliveryDate: '2099-06-15' },
      });
      await updateOrderStatus(order.id, owner, { orderStatus: 'confirmed' });
      assert.equal(await stock(), 0);
      status.mock.resetCalls();

      const cancel = () => cancelOrder(order.id, buyer, 'Changed plans');
      const cook = () => updateOrderStatus(order.id, owner, { orderStatus: 'in_kitchen' });
      const [first, stale] = winner === 'cancelled' ? [cancel, cook] : [cook, cancel];

      // Pause the stale operation after its read, just before the conditional write.
      // Commit the competing operation, then execute the original database write.
      const write = Order.findOneAndUpdate.bind(Order);
      const pause = sub.mock.method(Order, 'findOneAndUpdate', async (...args) => {
        pause.mock.restore();
        await first();
        return write(...args);
      });
      await assert.rejects(stale(), { name: 'ServiceError', status: 409 });
      await assert.rejects(cancel(), { name: 'ServiceError', status: 400 });

      const saved = await Order.findById(order.id);
      assert.equal(saved.orderStatus, winner);
      assert.equal(await stock(), winner === 'cancelled' ? 2 : 0);
      assert.equal(cancelled.mock.callCount(), winner === 'cancelled' ? 1 : 0);
      assert.equal(status.mock.callCount(), winner === 'in_kitchen' ? 1 : 0);
    });
  }
});
