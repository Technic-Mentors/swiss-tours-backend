'use strict';

const nodemailer = require('nodemailer');
const env = require('../config/env');
const settings = require('./settings');
const fs = require('fs');
const path = require('path');
const { queryOne } = require('../config/db');
const { createBookingActionLinks } = require('./bookingActions');

/* Where submitted receipts are stored. Kept as a literal rather than imported
   from the bookings controller, which requires this file - a cycle would
   leave one of the two half-built at load time. */
const RECEIPT_ROOT = path.join(__dirname, '..', 'private', 'receipts');
const { normalizeWhatsAppNumber } = require('./phone');

/**
 * Email notifications for new enquiries, over Gmail.
 *
 * Setup is two values in .env - the Gmail address and a Google App Password.
 * Everything else (host, port, TLS, the From address) is derived, because
 * Gmail only accepts one combination anyway.
 *
 * Leave GMAIL_USER empty and email is simply off: enquiries are still saved
 * and listed in the admin panel.
 */

let transporter = null;
let warned = false;

function getTransporter() {
  if (!env.gmail.user || !env.gmail.pass) return null;
  if (transporter) return transporter;

  transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: env.gmail.user,
      // Google shows app passwords with spaces; they are not part of the secret.
      pass: env.gmail.pass.replace(/\s+/g, ''),
    },
  });

  return transporter;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Pickup times in an email are read by a guest and by a chauffeur, so they are
 * written out rather than left as 15/01/2027, 14:30:00 - and pinned to Zurich,
 * because the time that matters is the one at the kerb, not the one on
 * whichever machine happens to be sending the mail.
 */
function formatDateTime(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Zurich',
  });
}

/** The rows that make up the enquiry, skipping anything the guest left blank. */
function buildRows(enquiry) {
  return [
    ['Name', enquiry.full_name],
    ['Phone', enquiry.phone],
    ['Email', enquiry.email],
    ['Service', enquiry.service_type],
    ['Vehicle', enquiry.vehicle_name],
    ['Pickup', enquiry.pickup],
    ['Drop-off', enquiry.dropoff],
    ['Date & time', formatDateTime(enquiry.travel_datetime)],
    ['Flight', enquiry.flight_number],
    ['Passengers', enquiry.passengers],
    ['Suitcases', enquiry.suitcases],
    ['Return trip', enquiry.return_trip ? 'Yes' : null],
    ['Message', enquiry.message],
    ['Sent from', enquiry.source_page],
  ].filter(([, value]) => value !== null && value !== undefined && value !== '');
}

function buildHtml(enquiry, rows) {
  const cells = rows
    .map(
      ([label, value]) =>
        `<tr>
           <td style="padding:8px 14px;border-bottom:1px solid #e8e1d5;color:#6b6459;white-space:nowrap;vertical-align:top">${escapeHtml(label)}</td>
           <td style="padding:8px 14px;border-bottom:1px solid #e8e1d5;color:#16202e"><strong>${escapeHtml(value)}</strong></td>
         </tr>`,
    )
    .join('');

  const waNumber = normalizeWhatsAppNumber(enquiry.phone);

  return `<!doctype html>
<html><body style="margin:0;background:#f2efe9;font-family:-apple-system,Segoe UI,Roboto,sans-serif">
  <div style="max-width:620px;margin:0 auto;padding:28px 18px">
    <div style="background:#0a121e;border-radius:12px 12px 0 0;padding:22px 26px">
      <div style="font-size:18px;letter-spacing:.1em;color:#f5f1ea;font-weight:600">SWISS TOUR &amp; TRANSFER</div>
      <div style="font-size:11px;letter-spacing:.22em;color:#d2ad6e;margin-top:4px">NEW ENQUIRY</div>
    </div>

    <div style="background:#fff;border:1px solid #e0d9cc;border-top:0;border-radius:0 0 12px 12px;padding:8px 12px 20px">
      <table style="width:100%;border-collapse:collapse;font-size:14px">${cells}</table>

      <div style="padding:18px 14px 4px">
        <a href="https://wa.me/${waNumber}"
           style="display:inline-block;background:#25d366;color:#06301a;text-decoration:none;font-weight:700;font-size:13px;padding:11px 20px;border-radius:8px">
          Reply on WhatsApp
        </a>
        <a href="${escapeHtml(env.siteUrl)}/admin/enquiries"
           style="display:inline-block;margin-left:8px;border:1px solid #e0d9cc;color:#7a5c25;text-decoration:none;font-weight:600;font-size:13px;padding:10px 20px;border-radius:8px">
          Open admin panel
        </a>
      </div>
    </div>

    <p style="color:#8a8275;font-size:12px;text-align:center;margin-top:18px">
      Sent automatically by your website when someone submits the booking form.
    </p>
  </div>
</body></html>`;
}

/** Who the notification goes to: the admin setting, else the contact email. */
async function recipient() {
  return (await settings.get('notification_email', '')) || (await settings.get('email', ''));
}

/**
 * Notify the business about a new enquiry.
 * Never throws - a mail failure must not fail the guest's submission.
 */
async function sendEnquiryNotification(enquiry) {
  const transport = getTransporter();

  if (!transport) {
    if (!warned) {
      console.warn('[mail] GMAIL_USER / GMAIL_APP_PASSWORD not set - enquiry emails are off.');
      warned = true;
    }
    return { sent: false, reason: 'not_configured' };
  }

  try {
    const to = await recipient();
    if (!to) return { sent: false, reason: 'no_recipient' };

    const rows = buildRows(enquiry);

    await transport.sendMail({
      // Gmail rewrites From to the authenticated account, so use it directly.
      from: `Swiss Tour & Transfer <${env.gmail.user}>`,
      to,
      replyTo: enquiry.email || undefined,
      subject: `New enquiry: ${enquiry.full_name}${enquiry.vehicle_name ? ` - ${enquiry.vehicle_name}` : ''}`,
      text: rows.map(([label, value]) => `${label}: ${value}`).join('\n'),
      html: buildHtml(enquiry, rows),
    });

    return { sent: true };
  } catch (err) {
    console.error('[mail] Could not send the enquiry notification:', err.message);
    return { sent: false, reason: err.message };
  }
}

/* --------------------------------------------------------- booking emails */

/**
 * Booking mail wears the same shell as the enquiry notification above - dark
 * masthead, gold eyebrow, cream page - so whatever lands in someone's inbox
 * reads as one company rather than two.
 *
 * Everything is inline styles on tables and divs. Gmail, Outlook and Apple
 * Mail each throw away <style> blocks, and Outlook ignores flexbox and grid
 * outright, so a layout built with those collapses into unstyled text in the
 * places it matters most.
 */
const STATUS_TONES = {
  confirmed: ['#e9f3ec', '#2d6a43'],
  completed: ['#e9f3ec', '#2d6a43'],
  payment_verified: ['#e8f0f7', '#2a5a80'],
  rejected: ['#f7ecea', '#8c3a33'],
  cancelled: ['#f1efec', '#6b6459'],
};

/**
 * The wording used when the admin has not written their own.
 *
 * These are short on purpose: the reference, status, journey and price all
 * have their own blocks in the layout below, so a body that repeats them
 * reads like a form rather than a message. The same strings are pre-filled
 * in Booking settings, so what the admin edits is what they saw.
 */
const DEFAULT_TEMPLATES = {
  customer_received_subject: 'We have your booking request, {reference}',
  customer_received_body:
    'Thank you {name}. We have your request and our team is going over the route, the vehicle and the price now. We will come back to you shortly to confirm everything.',
  status_subject: 'Your booking {reference} is {status}',
  status_body: 'Hello {name}, there is an update on your booking with us: it is now {status}.',
  payment_rejected_subject: 'We could not verify the receipt for {reference}',
  payment_rejected_body:
    'Hello {name}, we were not able to verify the payment receipt sent for this booking.',
  admin_new_subject: 'New booking {reference} - {status}',
  admin_new_body: '{name} has requested {vehicle} from {pickup} to {dropoff} on {pickup_at}.',
};

/** A booking_settings row that holds JSON, or {} if it is missing or broken. */
async function readJsonSetting(key) {
  try {
    const row = await queryOne('SELECT setting_value FROM booking_settings WHERE setting_key=?', [key]);
    return JSON.parse(row?.setting_value || '{}');
  } catch {
    return {};
  }
}

const EYEBROWS = {
  confirmed: 'Booking confirmed',
  completed: 'Journey completed',
  payment_verified: 'Payment verified',
  rejected: 'Booking declined',
  cancelled: 'Booking cancelled',
};

function mailShell(eyebrow, body) {
  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f2efe9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
  <div style="max-width:620px;margin:0 auto;padding:28px 18px">
    <div style="background:#0a121e;border-radius:12px 12px 0 0;padding:22px 26px">
      <div style="font-size:18px;letter-spacing:.1em;color:#f5f1ea;font-weight:600">SWISS TOUR &amp; TRANSFER</div>
      <div style="font-size:11px;letter-spacing:.22em;color:#d2ad6e;margin-top:5px">${escapeHtml(eyebrow).toUpperCase()}</div>
    </div>
    <div style="background:#ffffff;border:1px solid #e0d9cc;border-top:0;border-radius:0 0 12px 12px;padding:24px 26px 26px">${body}</div>
    <p style="color:#8a8275;font-size:12px;line-height:1.6;text-align:center;margin:18px 0 0">
      Swiss Tour &amp; Transfer &middot; private chauffeur service across Switzerland
    </p>
  </div>
</body></html>`;
}

function referenceBlock(booking, statusLabel) {
  const [bg, fg] = STATUS_TONES[booking.status] || ['#fdf3e3', '#95681a'];
  return `<div style="padding-bottom:20px;border-bottom:1px solid #eee7da">
    <div style="font-size:11px;letter-spacing:.18em;color:#8a8275">BOOKING REFERENCE</div>
    <div style="font-size:23px;font-weight:700;color:#16202e;letter-spacing:.03em;margin-top:5px">${escapeHtml(booking.reference)}</div>
    <span style="display:inline-block;margin-top:12px;padding:6px 13px;border-radius:999px;background:${bg};color:${fg};font-size:12px;font-weight:700;letter-spacing:.03em">${escapeHtml(statusLabel)}</span>
  </div>`;
}

function messageBlock(text) {
  return `<p style="margin:20px 0 0;color:#3f4751;font-size:15px;line-height:1.65">${escapeHtml(text).replace(/\n/g, '<br>')}</p>`;
}

function detailsBlock(title, rows) {
  const clean = rows.filter(([, value]) => value !== null && value !== undefined && value !== '');
  if (!clean.length) return '';
  const cells = clean
    .map(
      ([label, value]) => `<tr>
        <td style="padding:9px 0;border-bottom:1px solid #f1ece2;color:#6b6459;font-size:13px;vertical-align:top;width:40%">${escapeHtml(label)}</td>
        <td style="padding:9px 0;border-bottom:1px solid #f1ece2;color:#16202e;font-size:14px"><strong>${escapeHtml(value)}</strong></td>
      </tr>`,
    )
    .join('');
  return `<div style="margin-top:24px">
    <div style="font-size:11px;letter-spacing:.18em;color:#8a8275;margin-bottom:4px">${escapeHtml(title).toUpperCase()}</div>
    <table style="width:100%;border-collapse:collapse">${cells}</table>
  </div>`;
}

function calloutBlock(title, value, note) {
  return `<div style="margin-top:24px;padding:15px 17px;background:#faf7f0;border:1px solid #e8e1d5;border-radius:10px">
    <div style="font-size:11px;letter-spacing:.18em;color:#8a8275">${escapeHtml(title).toUpperCase()}</div>
    <div style="font-size:19px;font-weight:700;color:#16202e;margin-top:4px">${escapeHtml(value)}</div>
    ${note ? `<div style="font-size:13px;color:#6b6459;margin-top:7px;line-height:1.55">${escapeHtml(note)}</div>` : ''}
  </div>`;
}

function buttonsBlock(buttons) {
  const list = buttons.filter(Boolean);
  if (!list.length) return '';
  const styles = {
    whatsapp: 'background:#25d366;color:#06301a;border:1px solid #25d366',
    primary: 'background:#0a121e;color:#f5f1ea;border:1px solid #0a121e',
    danger: 'background:#8c3a33;color:#ffffff;border:1px solid #8c3a33',
    plain: 'background:#ffffff;color:#7a5c25;border:1px solid #e0d9cc',
  };
  return `<div style="margin-top:26px">${list
    .map(
      ({ href, label, tone }) =>
        `<a href="${escapeHtml(href)}" style="display:inline-block;margin:0 8px 8px 0;${styles[tone] || styles.plain};text-decoration:none;font-weight:700;font-size:13px;padding:11px 20px;border-radius:8px">${escapeHtml(label)}</a>`,
    )
    .join('')}</div>`;
}

/** A titled paragraph - for prose, where detailsBlock would want a label. */
function sectionText(title, text) {
  return `<div style="margin-top:24px">
    <div style="font-size:11px;letter-spacing:.18em;color:#8a8275;margin-bottom:6px">${escapeHtml(title).toUpperCase()}</div>
    <p style="margin:0;color:#3f4751;font-size:14px;line-height:1.6">${escapeHtml(text).replace(/\n/g, '<br>')}</p>
  </div>`;
}

function noteBlock(text) {
  return `<p style="margin:24px 0 0;padding:13px 15px;background:#f6f3ec;border-radius:8px;color:#5c6470;font-size:13px;line-height:1.6">${escapeHtml(text)}</p>`;
}

/** Booking lifecycle mail. Delivery errors are returned/logged by caller and
 * never affect a booking already committed to the database. */
/**
 * Looks up the receipt so the business copy can carry it as an attachment.
 *
 * The file lives outside the web root and cannot be linked to, so without
 * this the only way to see a payment receipt is to open the admin panel.
 * Attaching it means the whole conversation - the booking, the proof of
 * payment, and the reply - happens in one inbox thread.
 *
 * It never goes to the customer: they are the one who sent it.
 */
async function receiptAttachment(booking) {
  if (!booking?.id) return [];
  try {
    const row = await queryOne(
      'SELECT file_name, stored_name, mime_type, file_size FROM booking_payments WHERE booking_id=? ORDER BY id DESC LIMIT 1',
      [booking.id],
    );
    if (!row) return [];

    const file = path.join(RECEIPT_ROOT, path.basename(row.stored_name));
    if (!fs.existsSync(file)) return [];

    /* Gmail refuses anything over 25 MB and the form caps uploads at 5 MB,
       so this is a guard against a file that got there another way. */
    if (Number(row.file_size) > 20 * 1024 * 1024) return [];

    return [{
      filename: String(row.file_name || 'receipt').replace(/[\r\n"]/g, '_').slice(0, 180),
      path: file,
      contentType: row.mime_type || 'application/octet-stream',
    }];
  } catch (err) {
    console.error('[mail] Could not attach the receipt:', err.message);
    return [];
  }
}

async function sendBookingMail({ kind, booking, note = '' }) {
  const transport = getTransporter();
  if (!transport) {
    if (!warned) { console.warn('[mail] GMAIL_USER / GMAIL_APP_PASSWORD not set - booking emails are off.'); warned=true; }
    return { sent: false, reason: 'not_configured' };
  }
  const toAdmin = await recipient();
  const labels = {
    pending: 'Pending review', pending_payment_verification: 'Pending payment verification',
    payment_verified: 'Payment verified', confirmed: 'Confirmed', rejected: 'Rejected',
    cancelled: 'Cancelled', completed: 'Completed',
  };
  const status = labels[booking.status] || booking.status;
  const amount = booking.final_price ?? booking.estimated_total;
  const priceLine = amount === null || amount === undefined ? 'Price: to be confirmed after booking review' : `${booking.final_price != null ? 'Final price' : 'Estimated price'}: CHF ${Number(amount).toFixed(2)}`;
  /* The journey, as the guest described it. The customer already knows who
     they are, so their own contact details are kept for the admin copy. */
  const journey = [
    ['Pickup', booking.pickup],
    ['Destination', booking.dropoff],
    ['Pickup time', formatDateTime(booking.pickup_at)],
    booking.return_trip ? ['Return', formatDateTime(booking.return_at) || 'To be arranged'] : null,
    ['Vehicle', booking.vehicle_name],
    ['Passengers', booking.passengers],
    booking.distance_km ? ['Distance', `${booking.distance_km} km`] : null,
    ['Paying by', booking.payment_method === 'bank_transfer' ? 'Bank transfer' : 'Cash to the chauffeur'],
  ].filter(Boolean);

  const customerRows = [
    ['Name', booking.full_name],
    ['Email', booking.email],
    ['Phone', booking.phone],
  ];

  const [bank, templates] = await Promise.all([
    readJsonSetting('bank_details'),
    readJsonSetting('email_templates'),
  ]);

  const context = {
    reference: booking.reference,
    status,
    name: booking.full_name,
    pickup: booking.pickup,
    dropoff: booking.dropoff,
    pickup_at: formatDateTime(booking.pickup_at) || '',
    vehicle: booking.vehicle_name,
    price: priceLine,
    note,
  };
  const fill = (value) => String(value || '').replace(/\{([a-z_]+)\}/gi, (_, key) => context[key] ?? '');

  const prefix = kind === 'new' ? 'customer_received' : kind === 'payment_rejected' ? 'payment_rejected' : 'status';
  const customerSubject = fill(templates[`${prefix}_subject`] || DEFAULT_TEMPLATES[`${prefix}_subject`]);
  const customerBody = fill(templates[`${prefix}_body`] || DEFAULT_TEMPLATES[`${prefix}_body`]);
  const adminSubject = fill(templates.admin_new_subject || DEFAULT_TEMPLATES.admin_new_subject);
  const adminBody = fill(templates.admin_new_body || DEFAULT_TEMPLATES.admin_new_body);

  const eyebrow =
    kind === 'payment_rejected'
      ? 'Receipt needs attention'
      : kind === 'new'
        ? 'Booking received'
        : EYEBROWS[booking.status] || 'Booking update';

  const closing =
    kind === 'payment_rejected'
      ? 'Please send a clear copy of your transfer receipt, or get in touch and we will sort it out with you.'
      : booking.status === 'confirmed'
        ? 'Your chauffeur and vehicle are reserved. We will be in touch shortly before pickup.'
        : booking.status === 'rejected' || booking.status === 'cancelled'
          ? 'Nothing has been charged. Do get in touch if you would like us to look at other options.'
          : 'This request is not confirmed yet. Our team reviews every booking by hand and will come back to you shortly.';

  const price = calloutBlock(
    amount === null || amount === undefined
      ? 'Price'
      : booking.final_price != null
        ? 'Final price'
        : 'Estimated price',
    amount === null || amount === undefined ? 'To be confirmed' : `CHF ${Number(amount).toFixed(2)}`,
    amount === null || amount === undefined
      ? 'We quote this journey by hand and will send you the amount before anything is due.'
      : booking.final_price != null
        ? null
        : 'Estimated from the route. We confirm the final amount before your journey.',
  );

  /* Only on a rejected receipt: the guest needs the account details again to
     pay a second time, and hunting for the first email is a poor way to find
     them. */
  const bankBlock =
    kind === 'payment_rejected' && bank.iban
      ? detailsBlock('Bank account', [
          ['Bank', bank.bank_name],
          ['Account holder', bank.account_holder],
          ['IBAN', bank.iban],
          ['SWIFT / BIC', bank.swift_bic],
          ['Payment reference', booking.reference],
        ])
      : '';

  const whatsapp = normalizeWhatsAppNumber(await settings.get('whatsapp_number', ''));
  const actionLinks =
    kind === 'new' && toAdmin && ['pending', 'pending_payment_verification'].includes(booking.status)
      ? await createBookingActionLinks(booking.id, env.siteUrl)
      : {};

  const customerHtml = mailShell(
    eyebrow,
    referenceBlock(booking, status) +
      messageBlock(customerBody) +
      detailsBlock('Your journey', journey) +
      price +
      bankBlock +
      (note ? sectionText('A note from our team', note) : '') +
      buttonsBlock([whatsapp && { href: `https://wa.me/${whatsapp}`, label: 'Message us on WhatsApp', tone: 'whatsapp' }]) +
      noteBlock(closing),
  );

  const adminHtml = mailShell(
    kind === 'new' ? 'New booking' : eyebrow,
    referenceBlock(booking, status) +
      messageBlock(kind === 'new' ? adminBody : customerBody) +
      detailsBlock('Customer', customerRows) +
      detailsBlock('Journey', journey) +
      price +
      (booking.payment_method === 'bank_transfer'
        ? noteBlock('A payment receipt was uploaded and is attached. Confirming this booking also approves the receipt.')
        : '') +
      buttonsBlock([
        actionLinks.confirm && { href: actionLinks.confirm, label: 'Confirm Booking', tone: 'primary' },
        actionLinks.reject && { href: actionLinks.reject, label: 'Reject Booking', tone: 'danger' },
        normalizeWhatsAppNumber(booking.phone) && {
          href: `https://wa.me/${normalizeWhatsAppNumber(booking.phone)}`,
          label: 'Reply on WhatsApp',
          tone: 'whatsapp',
        },
      ]),
  );

  const adminUpdateSubject =
    kind === 'new'
      ? adminSubject
      : `${booking.reference} · ${kind === 'payment_rejected' ? 'Payment receipt needs attention' : `Booking ${status.toLowerCase()} update`}`;
  const adminUpdateHtml =
    kind === 'new'
      ? adminHtml
      : mailShell(
          kind === 'payment_rejected' ? 'Payment receipt needs attention' : 'Booking status updated',
          referenceBlock(booking, status) +
            messageBlock(
              kind === 'payment_rejected'
                ? `Internal update: the payment receipt for ${booking.reference} was rejected.`
                : `Internal update: booking ${booking.reference} is now ${status.toLowerCase()}.`,
            ) +
            detailsBlock('Customer', customerRows) +
            detailsBlock('Journey', journey) +
            price +
            (note ? sectionText('Internal note', note) : '') +
            (booking.payment_method === 'bank_transfer'
              ? noteBlock(
                  kind === 'payment_rejected'
                    ? 'The customer has been notified that the receipt needs attention.'
                    : note.toLowerCase().includes('receipt has been approved')
                      ? 'The bank-transfer receipt was approved together with this booking confirmation.'
                      : 'Bank-transfer receipt status is available in the admin booking record.',
                )
              : ''),
        );

  /* The plain-text alternative, for clients that refuse HTML. */
  const asText = (intro, rows) =>
    [intro, '', `Reference: ${booking.reference}`, `Status: ${status}`, '', ...rows.map(([l, v]) => `${l}: ${v}`), '', priceLine, '', closing]
      .join('\n')
      .trim();

  const subject = customerSubject;

  try {
    if (booking.email) {
      await transport.sendMail({
        from: `Swiss Tour & Transfer <${env.gmail.user}>`,
        to: booking.email,
        subject,
        text: asText(customerBody, journey),
        html: customerHtml,
      });
    }
    if (toAdmin) {
      await transport.sendMail({
        from: `Swiss Tour & Transfer <${env.gmail.user}>`,
        to: toAdmin,
        replyTo: booking.email || undefined,
        attachments: booking.payment_method === 'bank_transfer' ? await receiptAttachment(booking) : [],
        subject: adminUpdateSubject,
        text: kind === 'new'
          ? [
              asText(adminBody, [...customerRows, ...journey]),
              actionLinks.confirm ? `Confirm booking: ${actionLinks.confirm}` : '',
              actionLinks.reject ? `Reject booking: ${actionLinks.reject}` : '',
            ].filter(Boolean).join('\n\n')
          : [
              `Internal booking update: ${booking.reference} is ${status.toLowerCase()}.`,
              '',
              ...customerRows.map(([label, value]) => `${label}: ${value}`),
              ...journey.map(([label, value]) => `${label}: ${value}`),
              '',
              priceLine,
              note ? `\nInternal note: ${note}` : '',
            ].join('\n'),
        html: adminUpdateHtml,
      });
    }
    return { sent: true };
  } catch (err) {
    console.error('[mail] Could not send booking notification:', err.message);
    return { sent: false, reason: err.message };
  }
}

/** Used by the admin "send a test email" button. */
async function sendTestEmail(to) {
  const transport = getTransporter();
  if (!transport) {
    throw new Error('Add GMAIL_USER and GMAIL_APP_PASSWORD to Backend/.env, then restart the backend.');
  }

  await transport.sendMail({
    from: `Swiss Tour & Transfer <${env.gmail.user}>`,
    to,
    subject: 'Swiss Tour & Transfer - test email',
    text: 'This is a test from your website admin panel. Enquiry notifications are working.',
    html: '<p>This is a test from your website admin panel. Enquiry notifications are working.</p>',
  });

  return true;
}

function isConfigured() {
  return Boolean(env.gmail.user && env.gmail.pass);
}

module.exports = { sendEnquiryNotification, sendBookingMail, sendTestEmail, isConfigured };
