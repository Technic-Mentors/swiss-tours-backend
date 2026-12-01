'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { query, queryOne, transaction } = require('../../config/db');
const { ApiError } = require('../../middleware/errorHandler');
const { sendBookingMail } = require('../../utils/mailer');

const PRIVATE_ROOT = path.join(__dirname, '..', '..', 'private', 'receipts');
const STATUS = ['pending', 'pending_payment_verification', 'payment_verified', 'confirmed', 'rejected', 'cancelled', 'completed'];

function point(lat, lng) {
  const a = Number(lat), b = Number(lng);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 ? [a, b] : null;
}

/** Straight-line distance, used only to sanity-check what OSRM sends back. */
function straightLineKm(a, b) {
  const toRad = (value) => (value * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]), dLng = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/**
 * Service area.
 *
 * A Swiss chauffeur company drives Switzerland and the regions just over its
 * borders - Milan, Munich, Lyon, Innsbruck, Paris at the far edge - not
 * another continent. Without this check a drop-off search that lands in the
 * wrong country still routes and still gets priced automatically: Zurich to
 * Lahore comes back from OSRM as a real 7,529 km drive and would be quoted
 * like any other transfer.
 *
 * Nothing is refused here. The team may still want an unusual job, so an
 * out-of-area request is accepted and simply never gets an automatic price -
 * the same path a booking takes when routing is down.
 *
 * The radius is measured from the middle of Switzerland and can be widened or
 * narrowed under Booking settings; the default stands in until it is set.
 */
const SERVICE_CENTRE = [46.8, 8.23];
const DEFAULT_SERVICE_RADIUS_KM = 500;

function serviceRadiusKm(rules) {
  const configured = Number(rules?.service_radius_km);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_SERVICE_RADIUS_KM;
}

function outsideServiceArea(points, radiusKm) {
  return points.some((p) => p && straightLineKm(SERVICE_CENTRE, p) > radiusKm);
}

async function routeBetween(from, to) {
  const url = `https://router.project-osrm.org/route/v1/driving/${from[1]},${from[0]};${to[1]},${to[0]}?overview=full&geometries=geojson`;
  const response = await fetch(url, { headers: { 'User-Agent': 'SwissTourTransferBooking/1.0' }, signal: AbortSignal.timeout(9000) });
  if (!response.ok) throw new Error(`Routing service returned ${response.status}`);
  const data = await response.json();
  const route = data.routes?.[0];
  if (!route) throw new Error('No drivable route returned');
  const distanceKm = Math.round(route.distance / 10) / 100;
  /* OSRM snaps both ends to the nearest road. When there is no road near a
     point - or none reachable - both ends snap to the same node and the reply
     is a 0 km route, which would then be priced as a bare minimum fare.
     Two points more than a kilometre apart can never be a 0 km drive, so
     treat that as unroutable and let the booking fall through to a manual
     quote instead of inventing a price. */
  if (distanceKm < 0.1 && straightLineKm(from, to) > 1) throw new Error('No drivable route returned');
  return { distanceKm, durationMinutes: Math.ceil(route.duration / 60), geometry: route.geometry };
}

async function getSettings() {
  const rows = await query('SELECT setting_key, setting_value FROM booking_settings');
  return Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
}

function parsedConfig(rows) {
  const obj = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
  try { obj.bank = JSON.parse(obj.bank_details || '{}'); } catch { obj.bank = {}; }
  try { obj.rules = JSON.parse(obj.booking_rules || '{}'); } catch { obj.rules = {}; }
  return obj;
}

/**
 * What the booking form offers: every visible vehicle the admin has left
 * available for online booking. Availability is the `is_available` tick on
 * Booking Settings, not the car's name - renaming a car in the admin panel
 * must never drop it out of booking. A vehicle with no pricing row yet counts
 * as available and simply goes out for a manual quote.
 */
/* ------------------------------------------------------------- pricing */

/**
 * The rate sheet. Three small tables that every quote reads, so they are
 * fetched together and indexed once rather than queried per vehicle.
 */
async function loadPricing() {
  const [locations, prices, bands] = await Promise.all([
    query('SELECT id,name,postcode,country,lat,lng,is_origin FROM booking_locations WHERE is_enabled=1 ORDER BY sort_order,id'),
    query('SELECT location_id,vehicle_id,price FROM route_prices'),
    query('SELECT from_km,to_km,vehicle_id,mode,rate,reference_location_id FROM distance_bands ORDER BY sort_order,from_km'),
  ]);
  const priceFor = new Map(prices.map((p) => [`${p.location_id}:${p.vehicle_id}`, Number(p.price)]));
  return { locations, priceFor, bands };
}

const findLocation = (pricing, id) => pricing.locations.find((l) => Number(l.id) === Number(id)) || null;

/**
 * The flat price for a journey between two locations off the list.
 *
 * A route is a Zurich end - the airport or the city - and a priced place.
 * Which way round the guest is travelling makes no difference to the fare,
 * so the pair is matched in either direction. Airport to city is the one
 * case where both ends are origins; there the city's own row is the price.
 */
function fixedPriceFor(pricing, fromId, toId, vehicleId) {
  const from = findLocation(pricing, fromId);
  const to = findLocation(pricing, toId);
  if (!from || !to || from.id === to.id) return null;

  const key = (l) => `${l.id}:${vehicleId}`;
  const priced = (l) => pricing.priceFor.has(key(l));

  let end = null;
  if (Number(from.is_origin) === 1 && priced(to)) end = to;
  else if (Number(to.is_origin) === 1 && priced(from)) end = from;
  else if (Number(from.is_origin) === 1 && Number(to.is_origin) === 1) end = priced(to) ? to : priced(from) ? from : null;

  return end ? pricing.priceFor.get(key(end)) ?? null : null;
}

/**
 * What a driven distance costs when the journey is not on the list.
 *
 * The short bands charge a named route's price rather than a rate - under
 * 16 km costs what Zurich City costs, and so on - because that is how the
 * rate sheet is written.
 */
function bandPriceFor(pricing, km, vehicleId) {
  const band = pricing.bands.find(
    (b) =>
      Number(b.vehicle_id) === Number(vehicleId) &&
      km >= Number(b.from_km) &&
      (b.to_km === null || b.to_km === undefined || km < Number(b.to_km)),
  );
  if (!band) return null;

  if (band.mode === 'per_km') {
    return band.rate === null ? null : Math.round(km * Number(band.rate) * 100) / 100;
  }
  const reference = pricing.priceFor.get(`${band.reference_location_id}:${vehicleId}`);
  return reference === undefined ? null : reference;
}

/** The vehicles the booking form offers, with their class from the category. */
async function bookableVehicles() {
  return query(`SELECT v.id, v.name, v.tagline, v.description, v.passengers, v.suitcases, v.hand_bags, v.sort_order, v.slug,
    c.name AS class_name,
    (SELECT file_path FROM vehicle_photos p WHERE p.vehicle_id=v.id AND p.is_cover=1 LIMIT 1) AS image,
    COALESCE(p.is_available,1) AS is_available
    FROM vehicles v
    LEFT JOIN vehicle_pricing p ON p.vehicle_id=v.id
    LEFT JOIN vehicle_categories c ON c.id=v.category_id
    WHERE v.is_visible=1 AND COALESCE(p.is_available,1)=1 ORDER BY v.sort_order, v.id`);
}

/**
 * The published rate sheet, for the public rates page. Same tables the quote
 * reads, so a price changed in the admin panel shows here immediately.
 */
async function rates(req, res) {
  const [vehicles, pricing] = await Promise.all([bookableVehicles(), loadPricing()]);
  const columns = vehicles.map((v) => ({ id: v.id, name: v.name, className: v.class_name, passengers: v.passengers, suitcases: v.suitcases }));

  const rows = pricing.locations
    .filter((l) => columns.some((c) => pricing.priceFor.has(`${l.id}:${c.id}`)))
    .map((l) => ({
      id: l.id,
      name: l.name,
      postcode: l.postcode,
      country: l.country,
      prices: Object.fromEntries(columns.map((c) => [c.id, pricing.priceFor.get(`${l.id}:${c.id}`) ?? null])),
    }));

  const origins = pricing.locations.filter((l) => Number(l.is_origin) === 1).map((l) => l.name);

  /* The bands, in the shape the page prints them: one row per band with a
     column per vehicle, and the short bands naming the route they borrow. */
  const bandRows = [];
  for (const band of pricing.bands) {
    const key = `${band.from_km}-${band.to_km ?? ''}`;
    let row = bandRows.find((b) => b.key === key);
    if (!row) {
      row = { key, fromKm: Number(band.from_km), toKm: band.to_km === null ? null : Number(band.to_km), mode: band.mode, reference: null, prices: {} };
      bandRows.push(row);
    }
    if (band.mode === 'per_km') row.prices[band.vehicle_id] = Number(band.rate);
    else {
      row.reference = findLocation(pricing, band.reference_location_id)?.name ?? null;
      row.prices[band.vehicle_id] = pricing.priceFor.get(`${band.reference_location_id}:${band.vehicle_id}`) ?? null;
    }
  }

  res.json({ origins, columns, rows, bands: bandRows, currency: 'CHF' });
}

async function options(req, res) {
  const [vehicles, pricing, sRows] = await Promise.all([
    bookableVehicles(),
    loadPricing(),
    query("SELECT setting_key, setting_value FROM booking_settings WHERE setting_key IN ('bank_details','booking_rules')"),
  ]);
  const config = parsedConfig(sRows);
  /* A location you can be driven TO for a listed price, as opposed to one
     that is only ever a starting point. */
  const pricedIds = new Set([...pricing.priceFor.keys()].map((k) => Number(k.split(':')[0])));
  res.json({
    vehicles,
    locations: pricing.locations.map((l) => ({
      id: l.id,
      name: l.name,
      postcode: l.postcode,
      country: l.country,
      lat: l.lat === null ? null : Number(l.lat),
      lng: l.lng === null ? null : Number(l.lng),
      isOrigin: Number(l.is_origin) === 1,
      hasPrice: pricedIds.has(Number(l.id)),
    })),
    bank: config.bank || {},
    rules: { enable_return: true, enable_bank_transfer: true, ...(config.rules || {}) },
  });
}

/**
 * A quote.
 *
 * Three ways a journey gets a price, in order: straight off the rate sheet
 * when both ends were picked from the list, from the distance bands when an
 * address was typed and we can route it, and otherwise not at all - the
 * booking is still taken and the team quotes it by hand.
 *
 * No surcharges. The sheet's prices are what the journey costs.
 */
async function calculate(req, res) {
  const body = req.body || {};
  const vehicleId = Number.isInteger(Number(body.vehicle_id)) && Number(body.vehicle_id) > 0 ? Number(body.vehicle_id) : null;
  const wantsReturn = Boolean(body.return_trip);

  const [vehicles, pricing] = await Promise.all([bookableVehicles(), loadPricing()]);

  const fromId = Number(body.from_location_id) || null;
  const toId = Number(body.to_location_id) || null;
  if (fromId || toId) {
    const from = findLocation(pricing, fromId), to = findLocation(pricing, toId);
    if (!from || !to) throw ApiError.badRequest('A selected booking location is no longer active. Choose current locations from the list.');
    if (from.id === to.id) throw ApiError.badRequest('Pickup and destination must be different locations.');
    if (Number(from.is_origin) !== 1 && Number(to.is_origin) !== 1) throw ApiError.badRequest('One end of the journey must be a configured route origin.');
  }
  const pack = (estimates, extra) => {
    const chosen = vehicleId ? estimates[vehicleId] : null;
    res.json({
      available: true,
      estimates,
      estimate: chosen?.estimate ?? null,
      breakdown: chosen?.breakdown ?? null,
      manualQuote: vehicleId ? chosen?.estimate == null : false,
      ...extra,
    });
  };

  /* ---- on the list ---- */
  if (fromId && toId) {
    const from = findLocation(pricing, fromId);
    const to = findLocation(pricing, toId);
    const a = from && from.lat != null ? [Number(from.lat), Number(from.lng)] : null;
    const b = to && to.lat != null ? [Number(to.lat), Number(to.lng)] : null;

    const legs = vehicles.map((v) => [v.id, fixedPriceFor(pricing, fromId, toId, v.id)]);
    const onTheSheet = legs.some(([, leg]) => leg !== null);

    if (onTheSheet) {
      const estimates = {};
      for (const [id, leg] of legs) {
        const total = leg === null ? null : wantsReturn ? Math.round(leg * 2 * 100) / 100 : leg;
        estimates[id] = {
          estimate: total,
          breakdown: leg === null ? null : { source: 'fixed_route', outbound: leg, return: wantsReturn ? leg : 0, surcharges: 0, from: from?.name, to: to?.name },
        };
      }
      /* The map and the "about an hour" line are worth having, but the fare
         does not depend on them - a routing failure here changes nothing. */
      let out = null;
      if (a && b) {
        try { out = await routeBetween(a, b); } catch { out = null; }
      }
      return pack(estimates, { fixedRoute: true, outbound: out, return: null, from: a, to: b });
    }

    /* Two places off the list with no fare between them - Wallisellen to
       Winterthur, say. We know where both are, so it is still a journey we
       can measure and charge for by the band. */
    if (a && b) {
      let out = null;
      try { out = await routeBetween(a, b); } catch { out = null; }
      if (out) {
        const estimates = {};
        for (const v of vehicles) {
          const leg = bandPriceFor(pricing, out.distanceKm, v.id);
          const total = leg === null ? null : wantsReturn ? Math.round(leg * 2 * 100) / 100 : leg;
          estimates[v.id] = {
            estimate: total,
            breakdown: leg === null ? null : { source: 'distance_band', outbound: leg, return: wantsReturn ? leg : 0, surcharges: 0, km: out.distanceKm },
          };
        }
        return pack(estimates, { fixedRoute: false, outbound: out, return: null, from: a, to: b });
      }
    }

    return pack(Object.fromEntries(vehicles.map((v) => [v.id, { estimate: null, breakdown: null }])), { fixedRoute: false, outbound: null, return: null, from: a, to: b });
  }

  /* ---- typed address: route it, then read the band ---- */
  const origin = point(body.pickup_lat, body.pickup_lng);
  const destination = point(body.dropoff_lat, body.dropoff_lng);
  if (!origin || !destination) throw ApiError.badRequest('Choose pickup and drop-off results from the location suggestions.', 'bad_coordinates');

  const settingRows = await query("SELECT setting_key,setting_value FROM booking_settings WHERE setting_key='booking_rules'");
  let bookingRules = {};
  try { bookingRules = JSON.parse(settingRows[0]?.setting_value || '{}'); } catch { bookingRules = {}; }

  if (outsideServiceArea([origin, destination], serviceRadiusKm(bookingRules))) {
    return res.status(200).json({ available: false, outOfArea: true, manualQuote: true, message: 'That journey is outside the area we price online. You can still continue and our team will quote it for you.' });
  }

  let out;
  try { out = await routeBetween(origin, destination); }
  catch { return res.status(200).json({ available: false, manualQuote: true, message: 'We could not calculate this route right now. You can continue and our team will confirm the price.' }); }

  let back = null;
  if (wantsReturn) {
    try { back = await routeBetween(destination, origin); } catch { back = null; }
  }

  const estimates = {};
  for (const v of vehicles) {
    const outPrice = bandPriceFor(pricing, out.distanceKm, v.id);
    const backPrice = wantsReturn ? (back ? bandPriceFor(pricing, back.distanceKm, v.id) : null) : 0;
    const total = outPrice === null || backPrice === null ? null : Math.round((outPrice + backPrice) * 100) / 100;
    estimates[v.id] = {
      estimate: total,
      breakdown: total === null ? null : { source: 'distance_band', outbound: outPrice, return: backPrice, surcharges: 0, km: out.distanceKm, returnKm: back?.distanceKm ?? null },
    };
  }
  return pack(estimates, { fixedRoute: false, outbound: out, return: back });
}

function validDatetime(raw, enforceAdvance = true) {
  const dt = new Date(raw);
  return raw && !Number.isNaN(dt.getTime()) && (!enforceAdvance || dt.getTime() >= Date.now() + 24 * 60 * 60 * 1000) ? dt : null;
}

function inspectReceipt(file) {
  if (!file) return null;
  const b = file.buffer;
  if (b.length > 5 * 1024 * 1024) throw ApiError.badRequest('Receipt must be 5 MB or smaller.', 'file_too_large');
  let mime = null, ext = null;
  if (b.subarray(0, 5).toString() === '%PDF-') { mime = 'application/pdf'; ext = '.pdf'; }
  else if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) { mime = 'image/jpeg'; ext = '.jpg'; }
  else if (b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) { mime = 'image/png'; ext = '.png'; }
  if (!mime || ![mime, 'application/octet-stream'].includes(file.mimetype)) throw ApiError.badRequest('Upload a valid JPG, PNG, or PDF receipt.', 'bad_file_type');
  return { mime, ext };
}

async function submit(req, res) {
  let body = req.body || {};
  if (typeof body.booking === 'string') { try { body = JSON.parse(body.booking); } catch { throw ApiError.badRequest('Booking details are invalid.'); } }
  const required = ['full_name','email','phone','pickup','dropoff','pickup_at','vehicle_id','payment_method'];
  if (required.some((k) => !String(body[k] ?? '').trim())) throw ApiError.badRequest('Complete all required booking details.');
  const idempotencyKey=String(body.idempotency_key||'').slice(0,80)||null;
  if(idempotencyKey){const prior=await queryOne('SELECT id,reference,status FROM bookings WHERE idempotency_key=?',[idempotencyKey]);if(prior)return res.status(200).json({...prior,message:'Your booking request has already been received.'});}
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email) || body.full_name.length > 160 || body.email.length > 190) throw ApiError.badRequest('Enter a valid name and email.');
  if(String(body.pickup).length>255||String(body.dropoff).length>255||String(body.country||'').length>100||String(body.requirements||'').length>5000||String(body.flight_number||'').length>40) throw ApiError.badRequest('One or more booking fields exceed the allowed length.');
  const digits = String(body.phone).replace(/\D/g, '');
  if (!/^\+|^00/.test(String(body.phone).trim()) || digits.length < 7 || digits.length > 15) throw ApiError.badRequest('Enter a valid phone number including its country code.');
  const pickupAt = validDatetime(body.pickup_at);
  const returnAt = body.return_trip ? validDatetime(body.return_at, false) : null;
  if (!pickupAt || (body.return_trip && (!returnAt || returnAt <= pickupAt))) throw ApiError.badRequest('Choose a pickup at least 24 hours from now and a valid return date.');
  const settingsRows=await query('SELECT setting_key,setting_value FROM booking_settings WHERE setting_key IN (\'booking_rules\',\'bank_details\')');
  const saved=parsedConfig(settingsRows), rules={enable_return:true,enable_bank_transfer:true,...(saved.rules||{})};
  if(body.return_trip&&!rules.enable_return) throw ApiError.badRequest('Return trips are temporarily unavailable.');
  /* Bank transfer is the only payment method now, so an incomplete or
     switched-off setup means the whole booking form has nothing to offer. */
  const bank=saved.bank||{};
  if(!rules.enable_bank_transfer||!bank.bank_name||!bank.account_holder||!bank.iban) throw ApiError.badRequest('Bookings are not currently available. Please contact us.');
  const maxDays=Number(rules.max_advance_days||0);
  if(maxDays>0&&pickupAt.getTime()>Date.now()+maxDays*24*60*60*1000) throw ApiError.badRequest(`Bookings can be made up to ${maxDays} days in advance.`);
  if (body.payment_method !== 'bank_transfer') throw ApiError.badRequest('Bank transfer is the only available payment method.');
  const vehicle = await queryOne(`SELECT v.id,v.name,v.passengers,v.suitcases,v.hand_bags
    FROM vehicles v LEFT JOIN vehicle_pricing p ON p.vehicle_id=v.id
    WHERE v.id=? AND v.is_visible=1 AND COALESCE(p.is_available,1)=1`, [Number(body.vehicle_id)]);
  if (!vehicle) throw ApiError.badRequest('The selected vehicle is no longer available.');
  const pax = Number(body.passengers), luggage = Number(body.suitcases), waitingMinutes=Number(body.waiting_minutes||0);
  if (!Number.isInteger(pax) || pax < 1 || pax > vehicle.passengers || !Number.isInteger(luggage) || luggage < 0 || luggage > vehicle.suitcases) throw ApiError.badRequest('Passenger or luggage count exceeds the selected vehicle capacity.');
  if(!Number.isInteger(waitingMinutes)||waitingMinutes<0||waitingMinutes>1440) throw ApiError.badRequest('Waiting time must be between 0 and 1,440 minutes.');
  const receipt = inspectReceipt(req.file);
  /* A journey picked off the list is priced from the rate sheet and needs no
     coordinates at all; a typed address needs them. Either way the price is
     worked out here, on the server, from the same code the quote uses. */
  const pricing = await loadPricing();
  const fromLocation = Number(body.from_location_id) || null;
  const toLocation = Number(body.to_location_id) || null;
  if (fromLocation || toLocation) {
    const from = findLocation(pricing, fromLocation), to = findLocation(pricing, toLocation);
    if (!from || !to) throw ApiError.badRequest('A selected booking location is no longer active. Choose current locations from the list.');
    if (from.id === to.id) throw ApiError.badRequest('Pickup and destination must be different locations.');
    if (Number(from.is_origin) !== 1 && Number(to.is_origin) !== 1) throw ApiError.badRequest('One end of the journey must be a configured route origin.');
  }
  const onTheList = Boolean(fromLocation && toLocation && findLocation(pricing, fromLocation) && findLocation(pricing, toLocation));

  const origin = point(body.pickup_lat, body.pickup_lng), destination = point(body.dropoff_lat, body.dropoff_lng);
  let route = null, returnRoute = null;
  if (origin && destination && !outsideServiceArea([origin, destination], serviceRadiusKm(rules))) {
    try { route = await routeBetween(origin, destination); } catch { route = null; }
    if (body.return_trip) try { returnRoute = await routeBetween(destination, origin); } catch { returnRoute = null; }
  }

  let priceInfo = { estimate: null, breakdown: null, manualQuote: true };
  if (onTheList || route) {
    const fakeRes = { status() { return this; }, json(value) { priceInfo = value; } };
    await calculate({ body: { ...body, vehicle_id: vehicle.id } }, fakeRes);
  }
  /* The listed end of the route, so the booking records which row priced it
     even after the rate sheet changes. */
  const routeLocationId = onTheList
    ? (Number(findLocation(pricing, fromLocation).is_origin) === 1 ? toLocation : fromLocation)
    : null;
  /* A receipt can only prove a transfer against a known amount. When the
     price is known the form already asked for one before letting the guest
     submit, so its absence here means something went wrong client-side -
     worth refusing rather than silently skipping verification. When the
     price is not yet known, there is nothing to transfer against, so no
     receipt is asked for: the booking goes to pending review, and our team
     confirms the price and sends payment instructions afterwards. */
  if (priceInfo.estimate != null && !receipt) throw ApiError.badRequest('Upload your bank transfer receipt to continue.');
  const reference = `STT-${new Date().toISOString().slice(2,10).replaceAll('-','')}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const status = receipt ? 'pending_payment_verification' : 'pending';
  let receiptStoredPath=null, connectionResult;
  try { connectionResult = await transaction(async (conn) => {
    const [insert] = await conn.execute(`INSERT INTO bookings (reference,idempotency_key,status,payment_method,full_name,email,phone,country,pickup,dropoff,pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,route_location_id,pickup_at,return_at,return_trip,passengers,suitcases,waiting_minutes,flight_number,requirements,vehicle_id,vehicle_name,distance_km,duration_minutes,return_distance_km,return_duration_minutes,route_geometry,return_route_geometry,pricing_snapshot,estimated_total,manual_quote)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [reference,idempotencyKey,status,body.payment_method,body.full_name.trim(),body.email.trim().toLowerCase(),digits,body.country||null,body.pickup.trim(),body.dropoff.trim(),origin?.[0]??null,origin?.[1]??null,destination?.[0]??null,destination?.[1]??null,routeLocationId,pickupAt,returnAt,body.return_trip?1:0,pax,luggage,waitingMinutes,body.flight_number||null,body.requirements||null,vehicle.id,vehicle.name,route?.distanceKm??null,route?.durationMinutes??null,returnRoute?.distanceKm??null,returnRoute?.durationMinutes??null,route?.geometry?JSON.stringify(route.geometry):null,returnRoute?.geometry?JSON.stringify(returnRoute.geometry):null,priceInfo.breakdown?JSON.stringify(priceInfo.breakdown):null,priceInfo.estimate,priceInfo.manualQuote?1:0]);
    const id = insert.insertId;
    await conn.execute('INSERT INTO booking_status_history (booking_id,old_status,new_status,note) VALUES (?,NULL,?,?)', [id,status,'Booking submitted by customer']);
    if (receipt) {
      fs.mkdirSync(PRIVATE_ROOT, { recursive: true });
      const stored = `${crypto.randomBytes(24).toString('hex')}${receipt.ext}`;
      receiptStoredPath=path.join(PRIVATE_ROOT, stored);
      fs.writeFileSync(receiptStoredPath, req.file.buffer, { flag: 'wx', mode: 0o600 });
      await conn.execute('INSERT INTO booking_payments (booking_id,file_name,stored_name,mime_type,file_size) VALUES (?,?,?,?,?)', [id,path.basename(req.file.originalname).slice(0,255),stored,receipt.mime,req.file.size]);
    }
    return id;
  }); } catch(error) { if(receiptStoredPath)try{fs.unlinkSync(receiptStoredPath);}catch{} if(error.code==='ER_DUP_ENTRY'&&idempotencyKey){const prior=await queryOne('SELECT id,reference,status FROM bookings WHERE idempotency_key=?',[idempotencyKey]);if(prior)return res.status(200).json({...prior,message:'Your booking request has already been received.'});} throw error; }
  sendBookingMail({ kind: 'new', booking: { id: connectionResult, reference, status, payment_method: body.payment_method, full_name: body.full_name, email: body.email, phone: digits, pickup: body.pickup, dropoff: body.dropoff, pickup_at: pickupAt, vehicle_name: vehicle.name, passengers: pax, distance_km: route?.distanceKm, estimated_total: priceInfo.estimate } }).catch((e) => console.error('[mail] booking notification failed:', e.message));
  res.status(201).json({ id: connectionResult, reference, status, message: 'Your booking request has been received. Our team will review your details and confirm your booking shortly.' });
}

module.exports = { options, calculate, submit, rates, routeBetween, STATUS, PRIVATE_ROOT };
