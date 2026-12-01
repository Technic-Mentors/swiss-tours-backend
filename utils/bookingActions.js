'use strict';

const crypto = require('crypto');
const { transaction } = require('../config/db');

const TOKEN_TTL_DAYS = 7;

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function createBookingActionLinks(bookingId, siteUrl) {
  const links = {};
  const actions = ['confirm', 'reject'];
  const tokens = actions.map((action) => {
    const token = crypto.randomBytes(32).toString('hex');
    links[action] = `${siteUrl}/booking-action#token=${token}`;
    return { action, token, hash: hashToken(token) };
  });

  await transaction(async (conn) => {
    const [bookings] = await conn.execute('SELECT id FROM bookings WHERE id=? FOR UPDATE', [bookingId]);
    if (!bookings.length) throw new Error('Cannot create email actions for a missing booking.');
    await conn.execute(
      'UPDATE booking_action_tokens SET expires_at=NOW() WHERE booking_id=? AND used_at IS NULL',
      [bookingId],
    );
    for (const { action, hash } of tokens) {
      await conn.execute(
        'INSERT INTO booking_action_tokens (booking_id,token_hash,action,expires_at) VALUES (?,?,?,DATE_ADD(NOW(),INTERVAL ? DAY))',
        [bookingId, hash, action, TOKEN_TTL_DAYS],
      );
    }
  });

  return links;
}

module.exports = { createBookingActionLinks, hashToken };
