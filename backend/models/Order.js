// models/Order.js
const mongoose = require('mongoose');
const { slotHours } = require('../validation');

const orderItemSchema = new mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Product',
    required: true
  },
  title: {
    type: String,
    required: true
  },
  variantId: {
    type: String,
    required: true
  },
  variantLabel: {
    type: String,
    required: true
  },
  weight: {
    type: String,
    default: ''
  },
  price: {
    type: Number,
    required: true
  },
  quantity: {
    type: Number,
    required: true,
    min: [1, 'Quantity cannot be less than 1']
  },
  imageUrl: {
    type: String,
    default: ''
  }
});

const orderSchema = new mongoose.Schema(
  {
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    items: {
      type: [orderItemSchema],
      validate: [
        (val) => val.length > 0,
        'An order must contain at least one item.'
      ]
    },

    // Server-only identity of one checkout attempt. Never accept these from the body.
    checkoutKey: { type: String, immutable: true, select: false },
    checkoutFingerprint: { type: String, immutable: true, select: false },

    // Bakery Domain Customizations
    customizations: {
      cakeMessage: {
        type: String,
        trim: true,
        maxlength: [50, 'Cake inscription cannot exceed 50 characters'],
        default: ''
      },
      greetingCardMessage: {
        type: String,
        trim: true,
        maxlength: [200, 'Greeting card message cannot exceed 200 characters'],
        default: ''
      },
      dietaryNote: {
        type: String,
        trim: true,
        default: ''
      }
    },

    // Fulfillment & Time-Slot Logistics
    fulfillment: {
      method: {
        type: String,
        enum: ['delivery', 'pickup'],
        default: 'delivery'
      },
      deliveryDate: {
        type: Date,
        required: [true, 'Please provide scheduled delivery/pickup date']
      },
      timeSlot: {
        type: String,
        enum: Object.keys(slotHours),
        required: [true, 'Please select a preferred time slot']
      },
      shippingAddress: {
        recipientName: { type: String, default: '' },
        recipientPhone: { type: String, default: '' },
        street: { type: String, default: '' },
        city: { type: String, default: '' },
        pincode: { type: String, default: '' }
      }
    },

    // Audited Financial Breakdown
    pricing: {
      itemsTotal: { type: Number, required: true },
      deliveryFee: { type: Number, default: 0 },
      taxAmount: { type: Number, default: 0 },
      totalAmount: { type: Number, required: true }
    },

    // A timed-out create is recovered by receipt. Expiry permits a lookup only.
    gatewayAttempt: {
      type: new mongoose.Schema({ token: String, until: Date }, { _id: false }),
      select: false,
    },

    // Payment Tracking
    payment: {
      method: {
        type: String,
        enum: ['cod', 'online_upi', 'card'],
        default: 'cod'
      },
      status: {
        type: String,
        enum: ['pending', 'paid', 'failed', 'refunded'],
        default: 'pending'
      },
      razorpayOrderId: String,
      refundedPaise: { type: Number, min: 0, default: 0 },
      transactionId: {
        type: String,
        default: ''
      }
    },

    // Kitchen & Delivery State Machine
    orderStatus: {
      type: String,
      enum: [
        'placed',
        'confirmed',
        'in_kitchen',
        'ready_for_pickup',
        'out_for_delivery',
        'delivered',
        'cancelled'
      ],
      default: 'placed'
    },
    cancellationReason: {
      type: String,
      default: ''
    }
  },
  {
    timestamps: true
  }
);

// Existing orders and clients without a key are outside this constraint.
orderSchema.index({ customer: 1, checkoutKey: 1 }, {
  unique: true, partialFilterExpression: { checkoutKey: { $type: 'string' } },
});

orderSchema.index({ 'payment.razorpayOrderId': 1 }, { sparse: true });

// The ID breaks ties when several orders share a timestamp.
orderSchema.index({ customer: 1, createdAt: -1, _id: -1 });
orderSchema.index({ createdAt: -1, _id: -1 });
// The variant removal guard uses $elemMatch on a single order line.
orderSchema.index({ 'items.product': 1, 'items.variantId': 1, orderStatus: 1 });
orderSchema.index({ orderStatus: 1, 'fulfillment.deliveryDate': 1 });

module.exports = mongoose.model('Order', orderSchema);