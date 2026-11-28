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
async function options(req, res) {
  const vehicles = await query(`SELECT v.id, v.name, v.tagline, v.description, v.passengers, v.suitcases, v.hand_bags, v.is_visible, v.sort_order, v.slug,
    (SELECT file_path FROM vehicle_photos p WHERE p.vehicle_id=v.id AND p.is_cover=1 LIMIT 1) AS image,
    p.base_fare, p.per_km_rate, p.minimum_fare, COALESCE(p.is_available,1) AS is_available
    FROM vehicles v LEFT JOIN vehicle_pricing p ON p.vehicle_id=v.id
    WHERE v.is_visible=1 AND COALESCE(p.is_available,1)=1 ORDER BY v.sort_order, v.id`);
  const [sRows, routes] = await Promise.all([
    query('SELECT setting_key, setting_value FROM booking_settings WHERE setting_key IN (\'bank_details\',\'booking_rules\')'),
    query('SELECT id, route_name, pickup_match, dropoff_match, vehicle_id, fixed_price FROM fixed_route_pricing WHERE is_enabled=1'),
  ]);
  const config = parsedConfig(sRows);
  res.json({ vehicles, bank: config.bank || {}, rules: {enable_return:true,enable_chauffeur:true,enable_bank_transfer:false,...(config.rules||{})}, fixedRoutes: routes });
}

async function calculate(req, res) {
  const body = req.body || {};
  const origin = point(body.pickup_lat, body.pickup_lng);
  const destination = point(body.dropoff_lat, body.dropoff_lng);
  if (!origin || !destination) throw ApiError.badRequest('Choose pickup and drop-off results from the location suggestions.', 'bad_coordinates');
  const settingRows = await query("SELECT setting_key,setting_value FROM booking_settings WHERE setting_key IN ('pricing_rules','booking_rules')");
  const rawSettings = Object.fromEntries(settingRows.map((r) => [r.setting_key, r.setting_value]));
  let bookingRules = {};
  try { bookingRules = JSON.parse(rawSettings.booking_rules || '{}'); } catch { bookingRules = {}; }
  /* Checked before routing, so an address on the wrong continent costs no
     OSRM call at all. */
  if (outsideServiceArea([origin, destination], serviceRadiusKm(bookingRules))) {
    return res.status(200).json({ available: false, outOfArea: true, manualQuote: true, message: 'That journey is outside the area we price online. You can still continue and our team will quote it for you.' });
  }
  let out;
  try { out = await routeBetween(origin, destination); }
  catch (err) { return res.status(200).json({ available: false, manualQuote: true, message: 'We could not calculate this route right now. You can continue and our team will confirm the price.' }); }
  let back = null;
  if (body.return_trip) {
    try { back = await routeBetween(destination, origin); } catch { back = null; }
  }
  const vehicleId = Number.isInteger(Number(body.vehicle_id)) && Number(body.vehicle_id)>0 ? Number(body.vehicle_id) : null;
  const pricingRows = vehicleId ? await query(`SELECT v.id AS vehicle_id,p.base_fare,p.per_km_rate,p.minimum_fare FROM vehicles v LEFT JOIN vehicle_pricing p ON p.vehicle_id=v.id WHERE v.id=? AND v.is_visible=1 AND COALESCE(p.is_available,1)=1`, [vehicleId]) : await query(`SELECT v.id AS vehicle_id,p.base_fare,p.per_km_rate,p.minimum_fare FROM vehicles v LEFT JOIN vehicle_pricing p ON p.vehicle_id=v.id WHERE v.is_visible=1 AND COALESCE(p.is_available,1)=1`);
  let surcharges = {};
  try { surcharges = JSON.parse(rawSettings.pricing_rules || '{}'); } catch { surcharges = {}; }
  let estimate = null;
  let breakdown = null;
  const pickupLabel=String(body.pickup||'').trim().toLowerCase(), dropoffLabel=String(body.dropoff||'').trim().toLowerCase();
  const estimates={};
  for(const pricing of pricingRows){
    let current=null, detail=null;
    const fixedFor=async(from,to)=>queryOne(`SELECT * FROM fixed_route_pricing WHERE is_enabled=1 AND (vehicle_id IS NULL OR vehicle_id=?) AND LOWER(?) LIKE CONCAT('%',LOWER(pickup_match),'%') AND LOWER(?) LIKE CONCAT('%',LOWER(dropoff_match),'%') ORDER BY vehicle_id IS NULL,id LIMIT 1`,[pricing.vehicle_id,from,to]);
    const fixedOut=await fixedFor(pickupLabel,dropoffLabel), fixedBack=back?await fixedFor(dropoffLabel,pickupLabel):null;
    const configured=pricing.base_fare!==null&&pricing.per_km_rate!==null&&pricing.minimum_fare!==null;
    const legPrice=(km,fixed)=>fixed?Number(fixed.fixed_price):configured?Math.max(Number(pricing.minimum_fare),Number(pricing.base_fare)+km*Number(pricing.per_km_rate)):null;
    const outPrice=legPrice(out.distanceKm,fixedOut), backPrice=back?legPrice(back.distanceKm,fixedBack):0;
    if(outPrice!==null&&backPrice!==null&&(!body.return_trip||back)){
      const airportPickup=body.airport_pickup?Number(surcharges.airport||0):0;
      const airportReturn=back&&/airport/i.test(dropoffLabel)?Number(surcharges.airport||0):0;
      const inNightWindow=(raw)=>{if(!raw||!surcharges.night_start||!surcharges.night_end)return false;const time=new Date(raw).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/Zurich'});const m=(x)=>{const [h,min]=x.split(':').map(Number);return h*60+min;};const t=m(time),a=m(surcharges.night_start),b=m(surcharges.night_end);return a<=b?t>=a&&t<b:t>=a||t<b;};
      /* Whether the out-of-hours window applies is decided by the clock alone.
         Deriving it from the fee instead would make a blank fee look like "no
         night leg", so the incomplete-config check below could never fire and
         a 23:30 pickup would quietly be sold with no night surcharge. */
      const nightOutApplies=inNightWindow(body.pickup_at), nightBackApplies=Boolean(back)&&inNightWindow(body.return_at);
      const nightOut=nightOutApplies?Number(surcharges.night||0):0, nightBack=nightBackApplies?Number(surcharges.night||0):0;
      const allowance=Math.max(0,Number(surcharges.waiting_allowance_minutes)||0),waited=Math.max(0,Number(body.waiting_minutes)||0),waitCharge=Math.max(0,waited-allowance)/60*(Number(surcharges.waiting_rate)||0);
      const incompleteAirport=(Boolean(body.airport_pickup||back&&/airport/i.test(dropoffLabel))&&(surcharges.airport===undefined||surcharges.airport===''));
      const hasNightWindow=Boolean(surcharges.night_start||surcharges.night_end), hasNightFee=surcharges.night!==undefined&&surcharges.night!=='', incompleteNightWindow=(hasNightWindow||hasNightFee)&&(!surcharges.night_start||!surcharges.night_end);
      const incompleteNight=(nightOutApplies||nightBackApplies)&&(surcharges.night===undefined||surcharges.night==='');
      const incompleteWaiting=waited>0&&(surcharges.waiting_allowance_minutes===undefined||surcharges.waiting_allowance_minutes==='')||waited>allowance&&(surcharges.waiting_rate===undefined||surcharges.waiting_rate==='');
      if(incompleteAirport||incompleteNightWindow||incompleteNight||incompleteWaiting){estimates[pricing.vehicle_id]={estimate:null,breakdown:null};continue;}
      const surcharge=airportPickup+airportReturn+nightOut+nightBack+waitCharge,total=outPrice+backPrice+surcharge;
      current=Math.round(total*100)/100;
      detail={outbound:Math.round(outPrice*100)/100,return:Math.round(backPrice*100)/100,surcharges:Math.round(surcharge*100)/100,airport:airportPickup+airportReturn,night:nightOut+nightBack,waiting:Math.round(waitCharge*100)/100,fixedRouteIds:[fixedOut?.id,fixedBack?.id].filter(Boolean),baseFare:configured?Number(pricing.base_fare):null,perKmRate:configured?Number(pricing.per_km_rate):null,minimumFare:configured?Number(pricing.minimum_fare):null,rateSnapshot:{...pricing},surchargeSnapshot:surcharges};
    }
    if(body.return_trip&&!back)current=null;
    estimates[pricing.vehicle_id]={estimate:current,breakdown:detail};
  }
  if(vehicleId){estimate=estimates[vehicleId]?.estimate??null;breakdown=estimates[vehicleId]?.breakdown??null;}
  res.json({ available: true, outbound: out, return: back, estimate, breakdown, estimates, manualQuote: vehicleId?Boolean(estimate===null||(body.return_trip&&!back)):false });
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
  const saved=parsedConfig(settingsRows), rules={enable_return:true,enable_chauffeur:true,enable_bank_transfer:false,...(saved.rules||{})};
  if(body.return_trip&&!rules.enable_return) throw ApiError.badRequest('Return trips are temporarily unavailable.');
  if(body.payment_method==='chauffeur'&&!rules.enable_chauffeur) throw ApiError.badRequest('Pay to Chauffeur is temporarily unavailable.');
  if(body.payment_method==='bank_transfer'){
    const bank=saved.bank||{};
    if(!rules.enable_bank_transfer||!bank.bank_name||!bank.account_holder||!bank.iban) throw ApiError.badRequest('Bank transfer is not currently configured. Please choose Pay to Chauffeur.');
  }
  const maxDays=Number(rules.max_advance_days||0);
  if(maxDays>0&&pickupAt.getTime()>Date.now()+maxDays*24*60*60*1000) throw ApiError.badRequest(`Bookings can be made up to ${maxDays} days in advance.`);
  if (!['chauffeur','bank_transfer'].includes(body.payment_method)) throw ApiError.badRequest('Choose an available payment method.');
  const vehicle = await queryOne('SELECT id,name,passengers,suitcases,hand_bags FROM vehicles WHERE id=? AND is_visible=1', [Number(body.vehicle_id)]);
  if (!vehicle) throw ApiError.badRequest('The selected vehicle is no longer available.');
  const pax = Number(body.passengers), luggage = Number(body.suitcases), waitingMinutes=Number(body.waiting_minutes||0);
  if (!Number.isInteger(pax) || pax < 1 || pax > vehicle.passengers || !Number.isInteger(luggage) || luggage < 0 || luggage > vehicle.suitcases) throw ApiError.badRequest('Passenger or luggage count exceeds the selected vehicle capacity.');
  if(!Number.isInteger(waitingMinutes)||waitingMinutes<0||waitingMinutes>1440) throw ApiError.badRequest('Waiting time must be between 0 and 1,440 minutes.');
  const receipt = inspectReceipt(req.file);
  if (body.payment_method === 'bank_transfer' && !receipt) throw ApiError.badRequest('Upload your bank transfer receipt to continue.');
  const origin = point(body.pickup_lat, body.pickup_lng), destination = point(body.dropoff_lat, body.dropoff_lng);
  let route = null, returnRoute = null;
  if (origin && destination && !outsideServiceArea([origin, destination], serviceRadiusKm(rules))) {
    try { route = await routeBetween(origin, destination); } catch { route = null; }
    if (body.return_trip) try { returnRoute = await routeBetween(destination, origin); } catch { returnRoute = null; }
  }
  let priceInfo = { estimate: null, breakdown: null, manualQuote: true };
  if (route) {
    const fakeRes = { status() { return this; }, json(value) { priceInfo = value; } };
    await calculate({ body: { ...body, vehicle_id: vehicle.id } }, fakeRes);
  }
  /* Bank transfer is only honest once there is a figure to transfer. The form
     hides it without one, and this is the same rule on the server: a request
     that arrives anyway is refused before the receipt is written to disk, so
     nobody ends up having paid an amount we never quoted. */
  if (body.payment_method === 'bank_transfer' && priceInfo.estimate == null) {
    throw ApiError.badRequest('We need to confirm the price for this journey before it can be paid by bank transfer. Please choose Pay to Chauffeur and our team will send you the amount.', 'price_not_available');
  }
  const reference = `STT-${new Date().toISOString().slice(2,10).replaceAll('-','')}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const status = body.payment_method === 'bank_transfer' ? 'pending_payment_verification' : 'pending';
  let receiptStoredPath=null, connectionResult;
  try { connectionResult = await transaction(async (conn) => {
    const [insert] = await conn.execute(`INSERT INTO bookings (reference,idempotency_key,status,payment_method,full_name,email,phone,country,pickup,dropoff,pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,pickup_at,return_at,return_trip,passengers,suitcases,waiting_minutes,flight_number,requirements,vehicle_id,vehicle_name,distance_km,duration_minutes,return_distance_km,return_duration_minutes,route_geometry,return_route_geometry,pricing_snapshot,estimated_total,manual_quote)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [reference,idempotencyKey,status,body.payment_method,body.full_name.trim(),body.email.trim().toLowerCase(),digits,body.country||null,body.pickup.trim(),body.dropoff.trim(),origin?.[0]??null,origin?.[1]??null,destination?.[0]??null,destination?.[1]??null,pickupAt,returnAt,body.return_trip?1:0,pax,luggage,waitingMinutes,body.flight_number||null,body.requirements||null,vehicle.id,vehicle.name,route?.distanceKm??null,route?.durationMinutes??null,returnRoute?.distanceKm??null,returnRoute?.durationMinutes??null,route?.geometry?JSON.stringify(route.geometry):null,returnRoute?.geometry?JSON.stringify(returnRoute.geometry):null,priceInfo.breakdown?JSON.stringify(priceInfo.breakdown):null,priceInfo.estimate,priceInfo.manualQuote?1:0]);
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

module.exports = { options, calculate, submit, routeBetween, STATUS, PRIVATE_ROOT };
