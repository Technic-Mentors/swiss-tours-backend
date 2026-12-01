'use strict';

const { queryOne, transaction } = require('../../config/db');
const { ApiError } = require('../../middleware/errorHandler');
const { sendBookingMail } = require('../../utils/mailer');
const { hashToken } = require('../../utils/bookingActions');

const FINAL_STATUSES = new Set(['confirmed', 'rejected', 'cancelled', 'completed']);

async function inspect(req, res) {
  const token = String(req.body?.token || '');
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    return res.json({ state: 'invalid', message: 'This booking action link is invalid.' });
  }

  const record = await queryOne(
    `SELECT t.action,t.used_at,(t.expires_at>NOW()) AS unexpired,b.status,b.payment_method,b.final_price,b.estimated_total,
            EXISTS(SELECT 1 FROM booking_payments p WHERE p.booking_id=b.id AND p.verification_status='pending') AS receipt_pending
       FROM booking_action_tokens t
       JOIN bookings b ON b.id=t.booking_id
      WHERE t.token_hash=? LIMIT 1`,
    [hashToken(token)],
  );
  if (!record) return res.json({ state: 'invalid', message: 'This booking action link is invalid.' });
  if (record.used_at || FINAL_STATUSES.has(record.status)) {
    return res.json({ state: 'processed', message: `This booking has already been processed (${record.status.replaceAll('_', ' ')}).` });
  }
  if (!Number(record.unexpired)) {
    return res.json({ state: 'expired', message: 'This booking action link has expired. Please use the admin panel to manage the booking.' });
  }
  return res.json({
    state: 'ready',
    action: record.action,
    receipt_pending: Boolean(Number(record.receipt_pending)),
    requires_final_price: record.action === 'confirm' && record.final_price == null && record.estimated_total == null,
    message: record.action === 'confirm' ? 'Review this request before confirming the booking.' : 'Reject this booking request?',
  });
}

async function act(req, res) {
  const token = String(req.body?.token || '');
  if (!/^[a-f0-9]{64}$/i.test(token)) throw ApiError.badRequest('This booking action link is invalid.');

  const suppliedPrice = req.body?.final_price;
  const finalPrice = suppliedPrice === '' || suppliedPrice === null || suppliedPrice === undefined
    ? null
    : Number(suppliedPrice);
  if (finalPrice !== null && (!Number.isFinite(finalPrice) || finalPrice < 0)) {
    throw ApiError.badRequest('Final price must be a non-negative amount.');
  }
  const owner = await queryOne('SELECT booking_id FROM booking_action_tokens WHERE token_hash=?', [hashToken(token)]);
  if (!owner) throw ApiError.notFound('This booking action link is invalid.');

  const outcome = await transaction(async (conn) => {
    const [bookings] = await conn.execute('SELECT * FROM bookings WHERE id=? FOR UPDATE', [owner.booking_id]);
    const booking = bookings[0];
    if (!booking) throw ApiError.notFound('Booking not found.');
    const [tokens] = await conn.execute(
      'SELECT id,booking_id,action,used_at,(expires_at>NOW()) AS unexpired FROM booking_action_tokens WHERE token_hash=? FOR UPDATE',
      [hashToken(token)],
    );
    const actionToken = tokens[0];
    if (!actionToken) throw ApiError.notFound('This booking action link is invalid.');
    if (actionToken.used_at) throw ApiError.conflict('This booking action link has already been used.');
    if (!Number(actionToken.unexpired)) {
      throw ApiError.conflict('This booking action link has expired. Please use the admin panel to manage the booking.');
    }
    if (Number(actionToken.booking_id) !== Number(booking.id)) throw ApiError.conflict('This booking action link is invalid.');

    const next = actionToken.action === 'confirm' ? 'confirmed' : 'rejected';
    const allowed = {
      pending: ['confirmed', 'rejected'],
      pending_payment_verification: ['confirmed', 'rejected'],
      payment_verified: ['confirmed', 'rejected'],
    };
    if (!(allowed[booking.status] || []).includes(next)) {
      throw ApiError.conflict(`This booking has already been processed (${booking.status.replaceAll('_', ' ')}).`);
    }
    let receiptApproved = false;
    if (next === 'confirmed' && booking.payment_method === 'bank_transfer') {
      const [receipts] = await conn.execute(
        'SELECT id FROM booking_payments WHERE booking_id=? AND verification_status=? FOR UPDATE',
        [booking.id, 'pending'],
      );
      if (booking.status === 'pending_payment_verification' && receipts.length) {
        await conn.execute(
          "UPDATE booking_payments SET verification_status='verified',review_note=?,reviewed_by=NULL,reviewed_at=NOW() WHERE booking_id=? AND verification_status='pending'",
          ['Approved with booking confirmation via secure email action', booking.id],
        );
        receiptApproved = true;
      } else {
        const [verifiedReceipts] = await conn.execute(
          "SELECT id FROM booking_payments WHERE booking_id=? AND verification_status='verified' LIMIT 1",
          [booking.id],
        );
        if (!verifiedReceipts.length) {
          throw ApiError.conflict('There is no pending bank-transfer receipt to approve for this booking.');
        }
      }
    }
    if (next === 'confirmed' && booking.final_price == null && booking.estimated_total == null && finalPrice == null) {
      throw ApiError.badRequest('Enter the final quoted price before confirming this manually priced booking.');
    }

    await conn.execute(
      'UPDATE bookings SET status=?,final_price=COALESCE(?,final_price) WHERE id=?',
      [next, finalPrice, booking.id],
    );
    await conn.execute(
      'INSERT INTO booking_status_history (booking_id,old_status,new_status,note,actor_name) VALUES (?,?,?,?,?)',
      [
        booking.id,
        booking.status,
        next,
        next === 'confirmed' && booking.status === 'pending_payment_verification'
          ? 'Booking and bank-transfer receipt approved via secure email action'
          : `Booking ${next} via secure email action`,
        'Email action',
      ],
    );
    await conn.execute(
      'UPDATE booking_action_tokens SET used_at=NOW() WHERE booking_id=? AND used_at IS NULL',
      [booking.id],
    );

    return {
      booking: { ...booking, status: next, final_price: finalPrice ?? booking.final_price },
      status: next,
      receiptApproved,
    };
  });

  let emailSent = false;
  try {
    const result = await sendBookingMail({
      kind: 'status',
      booking: outcome.booking,
      note: outcome.receiptApproved
        ? 'Your booking is confirmed and your bank-transfer receipt has been approved.'
        : '',
    });
    emailSent = Boolean(result?.sent);
    if (!emailSent) console.error('[mail] email-action customer notification was not sent:', result?.reason || 'not_sent');
  } catch (error) {
    console.error('[mail] email-action customer notification failed:', error.message);
  }

  res.json({
    state: 'success',
    status: outcome.status,
    email_sent: emailSent,
    message: `Booking ${outcome.status}. ${emailSent ? 'The customer has been notified by email.' : 'The customer email could not be sent; please contact them directly.'}`,
  });
}

module.exports = { inspect, act };
