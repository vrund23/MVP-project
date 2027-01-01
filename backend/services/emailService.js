// services/emailService.js
const nodemailer = require('nodemailer');
const logger = require('../logger');
const { requestLogFields, getRequestContext } = require('../middleware/requestContext');

const { mail: circuit, providerError } = require('./reliability');
const mail = require('../config/environment').mailConfig();
const transporter = mail?.gmail
  ? require('./gmailTransport')(mail.gmail)
  : mail?.transport && nodemailer.createTransport({
    ...mail.transport, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
  });

async function sendMail(message) {
  // Fence a slow recipient lookup before crossing the external side-effect boundary.
  await getRequestContext()?.renewLease?.();
  return circuit.run(async () => {
    try {
      return await submit(message);
    } catch (error) {
      const failure = providerError(error, 'Email delivery failed.');
      if (error?.responseCode >= 500) failure.permanent = true;
      throw failure;
    }
  });
}

async function submit({ from, to, subject, html }) {
  if (mail.gmail) return transporter.sendMail({ from, to, subject, html });
  const jobId = getRequestContext()?.jobId;
  try {
    if (transporter) return await transporter.sendMail({ from, to, subject, html });
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + mail.resendKey, 'Content-Type': 'application/json',
        ...(jobId && { 'Idempotency-Key': jobId }) },
      body: JSON.stringify({ from, to: [to], subject, html }),
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error('Email rejected'), {
        statusCode: response.status, rejected: response.status < 500 && response.status !== 408,
        retryAfter: response.headers.get('retry-after'),
      });
    }
    const result = await response.json();
    if (typeof result?.id !== 'string' || !result.id.trim()) throw new Error('Missing acknowledgement');
  } catch (error) {
    // A lost acknowledgement may mean the email was already accepted.
    const rejected = error?.rejected === true || error?.responseCode >= 400 ||
      ['CONN', 'AUTH', 'EHLO', 'RCPT TO', 'MAIL FROM'].includes(error?.command);
    throw Object.assign(new Error('Mail submission failed'), {
      uncertain: !rejected, statusCode: error?.statusCode,
      responseCode: error?.responseCode, retryAfter: error?.retryAfter,
    });
  }
}

function failed(error) {
  if (getRequestContext()?.jobId) throw error;
  return false;
}

// Escape at the HTML boundary so the stored notes and catalog values stay intact.
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function htmlText(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => entities[ch]).replace(/\r\n?|\n/g, '<br>');
}

const bakeryDate = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
});

function fulfillmentDate(order) {
  const date = new Date(order.fulfillment?.deliveryDate);
  return Number.isFinite(date.getTime()) ? bakeryDate.format(date) : 'Not specified';
}

// Helper: Customer Receipt Template
const generateReceiptHtml = (order, status) => {
  const items = Array.isArray(order.items) ? order.items : [];
  
  const itemsRows = items
    .map(
      (item) => `
      <tr style="border-bottom: 1px solid #f0e6df;">
        <td style="padding: 10px 0;">
          <strong>${htmlText(item.title || 'Item')}</strong><br/>
          <small style="color: #666;">Variant: ${htmlText(item.variantLabel || 'Standard')} (${htmlText(item.weight || 'Std')})</small>
        </td>
        <td style="padding: 10px; text-align: center;">${item.quantity || 1}</td>
        <td style="padding: 10px 0; text-align: right;">₹${Math.round((item.price || 0) * 100) * (item.quantity || 1) / 100}</td>
      </tr>
    `
    )
    .join('');

  const formattedSlot = order.fulfillment?.timeSlot
    ? order.fulfillment.timeSlot.replace(/_/g, ' ')
    : 'Standard Delivery';

  const orderNumber = order._id ? order._id.toString().slice(-8).toUpperCase() : 'NEW';

  return `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e0d4cc; border-radius: 8px; overflow: hidden;">
      <div style="background-color: #3b2314; color: #ffffff; padding: 20px; text-align: center;">
        <h2 style="margin: 0;">M Chocolates & Cakes</h2>
        <p style="margin: 5px 0 0; font-size: 14px;">Order ${status}</p>
      </div>

      <div style="padding: 24px; background-color: #fffaf5;">
        <p>Dear Customer,</p>
        <p>Thank you for choosing artisanal craftsmanship! Your order <strong>#${orderNumber}</strong> has been ${status}.</p>

        <h3 style="color: #3b2314; border-bottom: 2px solid #3b2314; padding-bottom: 5px;">Order Summary</h3>
        <table style="width: 100%; border-collapse: collapse;">
          <thead>
            <tr style="text-align: left; color: #777; font-size: 13px;">
              <th>Item</th>
              <th style="text-align: center;">Qty</th>
              <th style="text-align: right;">Subtotal</th>
            </tr>
          </thead>
          <tbody>
            ${itemsRows}
          </tbody>
        </table>

        <div style="margin-top: 15px; text-align: right; border-top: 1px solid #e0d4cc; padding-top: 10px;">
          <p style="margin: 3px 0;">Items Subtotal: <strong>₹${order.pricing?.itemsTotal || 0}</strong></p>
          <p style="margin: 3px 0;">Delivery Fee: <strong>₹${order.pricing?.deliveryFee || 0}</strong></p>
          <h3 style="margin: 8px 0; color: #3b2314;">Total: ₹${order.pricing?.totalAmount || 0}</h3>
        </div>

        <div style="background-color: #f7ede2; padding: 15px; border-radius: 6px; margin-top: 20px;">
          <h4 style="margin: 0 0 10px; color: #3b2314;">Fulfillment & Customization Details</h4>
          <p style="margin: 4px 0;"><strong>Method:</strong> ${(order.fulfillment?.method || 'delivery').toUpperCase()}</p>
          <p style="margin: 4px 0;"><strong>Fulfillment Date:</strong> ${fulfillmentDate(order)}</p>
          <p style="margin: 4px 0;"><strong>Delivery Slot:</strong> ${formattedSlot}</p>
          <p style="margin: 4px 0;"><strong>Cake Inscription:</strong> ${htmlText(order.customizations?.cakeMessage || 'None')}</p>
          <p style="margin: 4px 0;"><strong>Gift Card Note:</strong> ${htmlText(order.customizations?.greetingCardMessage || 'None')}</p>
          <p style="margin: 4px 0;"><strong>Dietary Note:</strong> ${htmlText(order.customizations?.dietaryNote || 'Standard')}</p>
        </div>
      </div>
    </div>
  `;
};

// Helper: Kitchen Operational Alert Template
const generateKitchenTicketHtml = (order) => {
  const itemsList = order.items
    .map(
      (item) => `
      <li style="margin-bottom: 8px;">
        <strong>${htmlText(item.title)}</strong> — ${htmlText(item.variantLabel)} (${htmlText(item.weight || 'Std')})
        <span style="color: #d9534f; font-weight: bold;">[x${item.quantity}]</span>
      </li>
    `
    )
    .join('');

  return `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 2px solid #d9534f; border-radius: 8px; overflow: hidden;">
      <div style="background-color: #d9534f; color: #ffffff; padding: 15px; text-align: center;">
        <h2 style="margin: 0;">🎂 NEW KITCHEN BAKING TICKET</h2>
        <p style="margin: 4px 0 0; font-size: 14px;">Order #${order._id.toString().slice(-8).toUpperCase()} | ${order.fulfillment.method.toUpperCase()}</p>
      </div>

      <div style="padding: 20px; background-color: #ffffff;">
        <div style="background-color: #fff3cd; border-left: 4px solid #ffeeba; padding: 12px; margin-bottom: 18px;">
          <h4 style="margin: 0 0 6px; color: #856404;">⚠️ DOMAIN CUSTOMIZATIONS</h4>
          <p style="margin: 3px 0;"><strong>Cake Inscription:</strong> "${htmlText(order.customizations?.cakeMessage || 'None')}"</p>
          <p style="margin: 3px 0;"><strong>Card Message:</strong> "${htmlText(order.customizations?.greetingCardMessage || 'None')}"</p>
          <p style="margin: 3px 0; color: #b71c1c;"><strong>Dietary Requirements:</strong> ${htmlText(order.customizations?.dietaryNote || 'None (Standard)')}</p>
        </div>

        <h4 style="margin: 0 0 8px; color: #333;">Items to Bake / Prepare:</h4>
        <ul style="padding-left: 20px; color: #333;">
          ${itemsList}
        </ul>

        <div style="background-color: #f8f9fa; border: 1px solid #e9ecef; padding: 12px; border-radius: 4px; margin-top: 15px;">
          <p style="margin: 3px 0;"><strong>Delivery Slot:</strong> ${order.fulfillment.timeSlot.replace(/_/g, ' ')}</p>
          <p style="margin: 3px 0;"><strong>Fulfillment Date:</strong> ${fulfillmentDate(order)}</p>
          ${
            order.fulfillment.method === 'delivery'
              ? `<p style="margin: 3px 0;"><strong>Recipient:</strong> ${htmlText(order.fulfillment.shippingAddress?.recipientName)} (${htmlText(order.fulfillment.shippingAddress?.recipientPhone)})</p>
                 <p style="margin: 3px 0;"><strong>Address:</strong> ${htmlText(order.fulfillment.shippingAddress?.street)}, ${htmlText(order.fulfillment.shippingAddress?.city)}</p>`
              : '<p style="margin: 3px 0;"><strong>Pickup:</strong> Customer picking up in store.</p>'
          }
          <p style="margin: 3px 0;"><strong>Payment Status:</strong> ${order.payment.status.toUpperCase()} (${order.payment.method})</p>
        </div>
      </div>
    </div>
  `;
};

// Send Customer Email
exports.sendCustomerOrderReceipt = async (customerEmail, order) => {
  if (!mail) return false;
  try {
    const status = order.orderStatus === 'confirmed' ? 'confirmed' : 'placed';
    const mailOptions = {
      from: mail.from,
      to: customerEmail,
      subject: `Order ${status} #${order._id.toString().slice(-8).toUpperCase()} - M Chocolates & Cakes`,
      html: generateReceiptHtml(order, status)
    };

    await sendMail(mailOptions);
    logger.info('Customer receipt sent', requestLogFields());
    return true;
  } catch (error) {
    logger.error('Customer receipt failed', requestLogFields());
    return failed(error);
  }
};

// Send Kitchen Owner Alert Email
exports.sendKitchenOrderAlert = async (order) => {
  if (!mail) return false;
  try {
    const mailOptions = {
      from: mail.from,
      to: mail.kitchen,
      subject: `[KITCHEN TICKET] Order #${order._id.toString().slice(-8).toUpperCase()} - ${order.fulfillment.timeSlot.replace(/_/g, ' ')}`,
      html: generateKitchenTicketHtml(order)
    };

    await sendMail(mailOptions);
    logger.info('Kitchen ticket sent', requestLogFields());
    return true;
  } catch (error) {
    logger.error('Kitchen alert failed', requestLogFields());
    return failed(error);
  }
};

// Send Status Update Email to Customer
exports.sendStatusUpdateEmail = async (customerEmail, order) => {
  if (!mail) return false;
  try {
    const statusMessages = {
      confirmed: 'Your order has been confirmed.',
      in_kitchen: 'Your treats are now being freshly prepared and baked in our kitchen!',
      ready_for_pickup: 'Your order is freshly packed and ready for store pickup!',
      out_for_delivery: 'Your bakery treats are out for delivery! Please keep your phone handy.',
      delivered: 'Your order has been delivered. Enjoy your sweet treats!'
    };

    const currentMsg = statusMessages[order.orderStatus] || `Your order status is now: ${order.orderStatus}`;

    const mailOptions = {
      from: mail.from,
      to: customerEmail,
      subject: `Order Update: #${order._id.toString().slice(-8).toUpperCase()} is now ${order.orderStatus.replace(/_/g, ' ').toUpperCase()}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px; border: 1px solid #e0d4cc; border-radius: 6px;">
          <h3 style="color: #3b2314;">M Chocolates & Cakes</h3>
          <p>Hi,</p>
          <p><strong>${htmlText(currentMsg)}</strong></p>
          <p>Order ID: <strong>#${order._id.toString().slice(-8).toUpperCase()}</strong></p>
          <p>Delivery Slot: <strong>${order.fulfillment.timeSlot.replace(/_/g, ' ')}</strong></p>
        </div>
      `
    };

    await sendMail(mailOptions);
    logger.info('Status email sent', requestLogFields());
    return true;
  } catch (error) {
    logger.error('Status email dispatch failed', requestLogFields());
    return failed(error);
  }
};

// Send Cancellation Confirmation Email
exports.sendCancellationEmail = async (customerEmail, order) => {
  if (!mail) return false;
  try {
    const mailOptions = {
      from: mail.from,
      to: customerEmail,
      subject: `Order Cancelled: #${order._id.toString().slice(-8).toUpperCase()}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px; border: 1px solid #f5c6cb; border-radius: 6px;">
          <h3 style="color: #721c24;">Order Cancelled</h3>
          <p>Your order <strong>#${order._id.toString().slice(-8).toUpperCase()}</strong> has been cancelled.</p>
          <p>Reason: <em>${htmlText(order.cancellationReason || 'Requested by customer/bakery')}</em></p>
          <p>If you were charged online, our team will initiate your refund within 3–5 business days.</p>
        </div>
      `
    };

    await sendMail(mailOptions);
    logger.info('Cancellation email sent', requestLogFields());
    return true;
  } catch (error) {
    logger.error('Cancellation email dispatch failed', requestLogFields());
    return failed(error);
  }
};

// Short operational notices never contain buyer addresses or dietary notes.
exports.sendOwnerNotice = async (order, action, lines = []) => {
  if (!mail) return false;
  const subjects = {
    stock: 'Low stock',
    reminder: 'Upcoming fulfillment',
    review: 'Online payment pending — review before releasing stock',
  };
  const subject = subjects[action] + ' #' + String(order._id).slice(-8).toUpperCase();
  const slot = order.fulfillment.timeSlot.replace(/_/g, ' ');
  try {
    await sendMail({
      from: mail.from, to: mail.kitchen, subject,
      html: '<h3>' + htmlText(subject) + '</h3><p>' + htmlText(fulfillmentDate(order) + ' · ' + slot) +
        '</p>' + lines.map(line => '<p>' + htmlText(line) + '</p>').join('') +
        '<p>Check the latest details on the owner dashboard.</p>',
    });
    return true;
  } catch (error) {
    return failed(error);
  }
};
