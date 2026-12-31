const { test } = require('node:test');
const assert = require('node:assert/strict');
const nodemailer = require('nodemailer');

test('transactional emails encode text, preserve line breaks and display the bakery date', async t => {
  const messages = [];
  const subjects = [];
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail({ html, subject }) {
      subjects.push(subject);
      messages.push(html);
      return { messageId: 'fixture' };
    },
  }));
  t.mock.method(console, 'log', () => {});
  process.env.EMAIL_USER = 'sender@example.test';
  process.env.EMAIL_PASS = 'fixture';
  const email = require('../services/emailService');
  const buyer = 'buyer@example.test';
  const order = {
    _id: '0123456789abcdef01234567',
    items: [{ title: 'Cake <mini>', variantLabel: 'Choco & Berry', weight: '1 <kg>', quantity: 1 }],
    customizations: {
      cakeMessage: 'Happy "18th" 🎂', greetingCardMessage: "Zoë's <gift>\r\nLove & माँ",
      dietaryNote: 'Eggless\n<No nuts>',
    },
    fulfillment: {
      method: 'delivery', timeSlot: 'morning_10_13', deliveryDate: '2030-02-28T19:00:00Z',
      shippingAddress: {
        recipientName: '<Buyer>', recipientPhone: '00123456789', street: '3 <Road>', city: 'A & B',
      },
    },
    orderStatus: 'placed',
    payment: { method: 'cod', status: 'pending' },
    cancellationReason: 'Customer <request>\nPlease call',
  };
  const original = structuredClone(order);
  await email.sendCustomerOrderReceipt(buyer, order);
  await email.sendKitchenOrderAlert(order);
  await email.sendCancellationEmail(buyer, order);
  assert.deepEqual(order, original);
  assert.equal(messages.length, 3);
  assert.match(subjects[0], /Order placed/i);
  assert.match(messages[0], /order placed/i);
  assert.doesNotMatch(messages[0], /confirmed|in preparation/i);
  await email.sendCustomerOrderReceipt(buyer, {
    ...order, orderStatus: 'confirmed', payment: { method: 'card', status: 'paid' },
  });
  assert.match(subjects[3], /Order confirmed/i);
  assert.match(messages[3], /order confirmed/i);
  assert.doesNotMatch(messages[3], /in preparation/i);
  for (const html of messages.slice(0, 2)) {
    for (const text of [
      'Cake &lt;mini&gt;', 'Choco &amp; Berry', '1 &lt;kg&gt;', 'Happy &quot;18th&quot; 🎂',
      'Zoë&#39;s &lt;gift&gt;<br>Love &amp; माँ', 'Eggless<br>&lt;No nuts&gt;', '01 Mar 2030',
    ]) assert.ok(html.includes(text), text);
  }
  assert.match(messages[1], /&lt;Buyer&gt; \(00123456789\)/);
  assert.match(messages[1], /3 &lt;Road&gt;, A &amp; B/);
  assert.match(messages[2], /Customer &lt;request&gt;<br>Please call/);
});
