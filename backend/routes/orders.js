const crypto = require('crypto');
const express = require('express');
const yup = require('yup');
const prisma = require('../config/prisma');
const validate = require('../middleware/validate');
const { authenticateToken } = require('../middleware/auth');
const { logAudit } = require('../utils/auditLogger');

const router = express.Router();

// ----------------------------------------------------
// Helper Functions
// ----------------------------------------------------

const STORE_TIMEZONE = process.env.STORE_TIMEZONE || 'Asia/Kolkata';

/**
 * Current date (YYYY-MM-DD) and time (HH:mm, 24h) in the store's timezone.
 */
const getStoreTimeParts = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: STORE_TIMEZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`
  };
};

/**
 * Checks if the store is currently open based on configuration settings.
 */
const isStoreOpenNow = async () => {
  try {
    const settings = await prisma.storeSetting.findMany();
    const settingsMap = settings.reduce((acc, curr) => {
      acc[curr.key] = curr.value;
      return acc;
    }, {});

    // Emergency manual shutdown override check
    if (settingsMap['store_status'] === 'CLOSED') {
      return false;
    }

    const openingTime = settingsMap['opening_time'] || '08:00';
    const closingTime = settingsMap['closing_time'] || '21:00';

    // Compare against the store's local time, not the server's (servers are usually UTC)
    const currentTimeStr = getStoreTimeParts().time;

    return currentTimeStr >= openingTime && currentTimeStr <= closingTime;
  } catch (error) {
    console.error('Store timings check error:', error);
    return true; // Fallback to true if config check fails
  }
};

/**
 * Helper to generate a unique order reference number.
 */
const generateOrderNumber = async () => {
  const dateStr = getStoreTimeParts().date.replace(/-/g, '');
  const randomSuffix = crypto.randomInt(100000, 1000000); // 6 digit random number
  return `SST-${dateStr}-${randomSuffix}`;
};

/**
 * Runs an order transaction, retrying with a fresh order number if two orders
 * happened to generate the same one (unique constraint violation, P2002).
 */
const withOrderNumberRetry = async (run, attempts = 3) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const target = String((error && error.meta && error.meta.target) || '');
      const isOrderNumberClash = error && error.code === 'P2002' && (target.includes('orderNumber') || target.includes('order_number'));
      if (!isOrderNumberClash || attempt >= attempts) throw error;
    }
  }
};

// ----------------------------------------------------
// Validation Schemas
// ----------------------------------------------------

const orderSchema = yup.object().shape({
  addressId: yup.string().uuid('Invalid Address ID.').required('Address selection is required.'),
  paymentMethod: yup.string().oneOf(['COD', 'QR_PAYMENT'], 'Invalid payment method.').required('Payment method is required.'),
  items: yup.array().of(
    yup.object().shape({
      variantId: yup.string().uuid('Invalid Variant ID.').required('Variant ID is required.'),
      quantity: yup.number().typeError('Quantity must be a number.').integer().required().min(1, 'Quantity must be at least 1.')
    })
  ).required('Cart items are required.').min(1, 'Cart cannot be empty.')
});

// All endpoints in this router require authentication
router.use(authenticateToken);

// ----------------------------------------------------
// Endpoints
// ----------------------------------------------------

/**
 * Get logged-in user's order history
 */
router.get('/', async (req, res) => {
  try {
    const orders = await prisma.order.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        paymentMethod: true,
        totalAmount: true,
        createdAt: true
      }
    });

    return res.json({
      success: true,
      orders
    });
  } catch (error) {
    console.error('Fetch customer orders error:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to retrieve order history.' }
    });
  }
});

/**
 * Get detailed single order spec (including items)
 */
router.get('/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        items: true
      }
    });

    if (!order || order.userId !== req.user.id) {
      return res.status(404).json({
        success: false,
        error: { code: 'ORDER_NOT_FOUND', message: 'Order not found.' }
      });
    }

    return res.json({
      success: true,
      order
    });
  } catch (error) {
    console.error('Fetch order details error:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to retrieve order details.' }
    });
  }
});

/**
 * Place a new order (COD/QR)
 */
router.post('/', validate(orderSchema), async (req, res) => {
  const userId = req.user.id;
  const { addressId, paymentMethod } = req.body;

  // Merge duplicate lines for the same variant so stock checks use the combined quantity
  const mergedItems = new Map();
  for (const item of req.body.items) {
    const existing = mergedItems.get(item.variantId);
    if (existing) existing.quantity += item.quantity;
    else mergedItems.set(item.variantId, { variantId: item.variantId, quantity: item.quantity });
  }
  const items = [...mergedItems.values()];

  // 1. Check Store Timings
  const open = await isStoreOpenNow();
  if (!open) {
    return res.status(400).json({
      success: false,
      error: { code: 'STORE_CLOSED', message: 'Sorry, the store is closed and not accepting online orders at this time.' }
    });
  }

  try {
    // 2. Fetch shipping address
    const address = await prisma.address.findUnique({
      where: { id: addressId }
    });

    if (!address || address.userId !== userId) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_ADDRESS', message: 'Selected address is invalid.' }
      });
    }

    const formattedAddress = `${address.recipientName}, ${address.recipientPhone}, ${address.addressLine1}, ${address.addressLine2 ? address.addressLine2 + ', ' : ''}${address.landmark ? address.landmark + ', ' : ''}${address.city}, ${address.state} - ${address.postalCode}`;

    // Execute order processing in single atomic transaction
    const { newOrder, updatedVariants } = await withOrderNumberRetry(() => prisma.$transaction(async (tx) => {
      let totalAccumulated = 0;
      const orderItemsToCreate = [];
      const stockDeductions = [];
      const stockTxLogs = [];

      // Batch fetch all cart variants in a single query to eliminate N+1 queries
      const variantIds = items.map(item => item.variantId);
      const fetchedVariants = await tx.variant.findMany({
        where: { id: { in: variantIds } },
        include: { product: true }
      });

      const variantMap = new Map(fetchedVariants.map(v => [v.id, v]));

      // Verify variant stocks and compile order data
      for (const item of items) {
        const variant = variantMap.get(item.variantId);

        if (!variant || variant.status !== 'ACTIVE' || variant.product.status !== 'ACTIVE') {
          throw new Error(`PRODUCT_NOT_AVAILABLE|One or more products in your cart are no longer available.`);
        }

        if (variant.stock < item.quantity) {
          throw new Error(`INSUFFICIENT_STOCK|${variant.product.name} (${variant.attributeValue}) is out of stock or has insufficient quantity.`);
        }

        const itemTotal = Number(variant.price) * item.quantity;
        totalAccumulated += itemTotal;

        orderItemsToCreate.push({
          productId: variant.productId,
          variantId: variant.id,
          productName: variant.product.name,
          variantName: `${variant.attributeName}: ${variant.attributeValue}`,
          price: variant.price,
          quantity: item.quantity
        });

        // Track variant stock deductions (applied below with an atomic stock guard)
        stockDeductions.push({
          id: variant.id,
          quantity: item.quantity,
          label: `${variant.product.name} (${variant.attributeValue})`
        });

        // Track inventory transaction logs
        stockTxLogs.push({
          variantId: variant.id,
          quantity: -item.quantity,
          transactionType: 'ORDER_DEDUCTION',
          reason: 'Order placed by customer'
        });
      }

      // Deduct stock atomically. The `stock >= quantity` condition is evaluated by the
      // database at update time, so two simultaneous orders can never oversell the same stock.
      for (const deduction of stockDeductions) {
        const result = await tx.variant.updateMany({
          where: { id: deduction.id, stock: { gte: deduction.quantity } },
          data: { stock: { decrement: deduction.quantity } }
        });
        if (result.count === 0) {
          throw new Error(`INSUFFICIENT_STOCK|${deduction.label} is out of stock or has insufficient quantity.`);
        }
      }
      const updatedVariants = await tx.variant.findMany({
        where: { id: { in: stockDeductions.map(d => d.id) } }
      });

      // Generate order number
      const orderNumber = await generateOrderNumber();

      // Delivery is free for now (checkout UI shows "Shipping Fees: FREE")
      const deliveryCharge = 0;

      // Create Order & OrderItems in database
      const createdOrder = await tx.order.create({
        data: {
          orderNumber,
          userId,
          status: 'PENDING',
          paymentMethod: paymentMethod || 'COD',
          totalAmount: totalAccumulated + deliveryCharge,
          deliveryCharge,
          recipientName: address.recipientName,
          recipientPhone: address.recipientPhone,
          deliveryAddress: formattedAddress,
          items: {
            create: orderItemsToCreate
          }
        }
      });

      // Insert inventory transaction logs linked to this order ID
      await tx.inventoryTransaction.createMany({
        data: stockTxLogs.map(log => ({
          ...log,
          referenceOrderId: createdOrder.id
        }))
      });

      return { newOrder: createdOrder, updatedVariants };
    }, { maxWait: 10000, timeout: 30000 }));

    // Log audit trail
    await logAudit(null, {
      tableName: 'orders',
      recordId: newOrder.id,
      action: 'INSERT',
      newValues: newOrder,
      userId
    });

    try {
      const { broadcast } = require('../utils/eventHub');
      broadcast('ORDER_PLACED', { orderId: newOrder.id, orderNumber: newOrder.orderNumber });
    } catch (err) {
      console.error('[EventHub Error] Failed to broadcast ORDER_PLACED:', err.message);
    }

    // Dispatch 2Factor Transactional SMS Alerts
    try {
      const { sendTransactionalSms } = require('../utils/twoFactor');
      
      // 1. Customer Order Confirmation SMS
      const customerSmsText = `Dear ${address.recipientName}, your order ${newOrder.orderNumber} worth Rs. ${newOrder.totalAmount} has been received by Shree Siddhivinayak Trading. Thank you!`;
      sendTransactionalSms(
        address.recipientPhone,
        customerSmsText
      ).catch(err => console.error('[2Factor TSMS Error] Customer confirmation failed:', err.message));

      // 2. Admin New Order Alert SMS
      const adminPhone = process.env.ADMIN_ALERT_PHONE || '9833607049';
      const adminSmsText = `NEW ORDER ALERT: Order ${newOrder.orderNumber} worth Rs. ${newOrder.totalAmount} placed by ${address.recipientName} (${address.recipientPhone}). Please check admin portal.`;
      sendTransactionalSms(
        adminPhone,
        adminSmsText
      ).catch(err => console.error('[2Factor TSMS Error] Admin alert failed:', err.message));

    } catch (err) {
      console.error('[2Factor TSMS Error] Failed to trigger order SMS alerts:', err.message);
    }

    // Trigger Admin Push & Socket Notifications for New Order & Low Stock
    try {
      const { sendNewOrderNotification, sendLowStockNotification } = require('../services/notification.service');
      
      // Send new order notifications
      sendNewOrderNotification(newOrder).catch(err => console.error('[Notification Trigger Error] sendNewOrderNotification failed:', err));

      // Check for low stock on any affected variants
      for (const variant of updatedVariants) {
        if (variant.stock < 5) {
          prisma.variant.findUnique({
            where: { id: variant.id },
            include: { product: true }
          }).then(fullVariant => {
            if (fullVariant) {
              sendLowStockNotification(fullVariant).catch(err => console.error('[Notification Trigger Error] sendLowStockNotification failed:', err));
            }
          }).catch(err => console.error('[Low Stock Fetch Error]', err));
        }
      }
    } catch (err) {
      console.error('[Notification Trigger Error] Failed to initialize notification triggers:', err.message);
    }

    return res.status(201).json({
      success: true,
      order: newOrder
    });
  } catch (error) {
    console.error('Checkout error:', error);
    const [code, msg] = error.message.includes('|') ? error.message.split('|') : ['CHECKOUT_FAILED', 'Failed to place order.'];

    return res.status(code === 'PRODUCT_NOT_AVAILABLE' || code === 'INSUFFICIENT_STOCK' ? 400 : 500).json({
      success: false,
      error: { code, message: msg }
    });
  }
});

/**
 * Customer cancel order
 * Allowed only in PENDING or CONFIRMED status.
 * Restores inventory stock.
 */
router.post('/:id/cancel', async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  try {
    const oldOrder = await prisma.order.findUnique({
      where: { id },
      include: { items: true }
    });

    if (!oldOrder || oldOrder.userId !== userId) {
      return res.status(404).json({
        success: false,
        error: { code: 'ORDER_NOT_FOUND', message: 'Order not found.' }
      });
    }

    if (oldOrder.status !== 'PENDING' && oldOrder.status !== 'CONFIRMED') {
      return res.status(400).json({
        success: false,
        error: { 
          code: 'CANNOT_CANCEL', 
          message: `Orders cannot be cancelled once they are ${oldOrder.status.toLowerCase()}.` 
        }
      });
    }

    const updatedOrder = await prisma.$transaction(async (tx) => {
      const stockRestoreUpdates = [];
      const stockTxLogs = [];

      // Restore stock for each item in the order
      for (const item of oldOrder.items) {
        if (item.variantId) {
          stockRestoreUpdates.push(
            tx.variant.update({
              where: { id: item.variantId },
              data: { stock: { increment: item.quantity } }
            })
          );

          stockTxLogs.push({
            variantId: item.variantId,
            quantity: item.quantity,
            transactionType: 'ORDER_RESTORE',
            reason: `Order cancelled by customer. Stock restored.`,
            referenceOrderId: id
          });
        }
      }

      await Promise.all(stockRestoreUpdates);

      if (stockTxLogs.length > 0) {
        await tx.inventoryTransaction.createMany({
          data: stockTxLogs
        });
      }

      return await tx.order.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date()
        }
      });
    });

    await logAudit(null, {
      tableName: 'orders',
      recordId: id,
      action: 'UPDATE',
      oldValues: oldOrder,
      newValues: updatedOrder,
      userId
    });

    // Trigger Admin Cancelled Order Notifications
    try {
      const { sendOrderCancelledNotification } = require('../services/notification.service');
      sendOrderCancelledNotification(updatedOrder).catch(err => console.error('[Notification Trigger Error] sendOrderCancelledNotification failed:', err));
    } catch (err) {
      console.error('[Notification Trigger Error] Failed to trigger sendOrderCancelledNotification:', err.message);
    }

    return res.json({
      success: true,
      message: 'Order cancelled successfully.',
      status: 'CANCELLED'
    });
  } catch (error) {
    console.error('Order cancellation error:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to cancel order.' }
    });
  }
});

router.isStoreOpenNow = isStoreOpenNow;
module.exports = router;
