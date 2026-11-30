'use strict';

const fs = require('fs');
const path = require('path');
const { query, queryOne, execute, transaction } = require('../../config/db');
const { ApiError } = require('../../middleware/errorHandler');
const { STATUS, PRIVATE_ROOT } = require('../public/bookingsController');
const { sendBookingMail } = require('../../utils/mailer');

const EDITABLE = new Set(['pending','pending_payment_verification','payment_verified','confirmed','rejected','cancelled','completed']);
const money = (n) => n === '' || n === null || n === undefined ? null : (Number.isFinite(Number(n)) && Number(n) >= 0 ? Number(n) : NaN);

async function list(req, res) {
  const page = Math.max(Number(req.query.page) || 1, 1), perPage = Math.min(Math.max(Number(req.query.per_page) || 20, 5), 100);
  const filters = ['1=1'], args = [];
  const status = String(req.query.status || '');
  if (STATUS.includes(status)) { filters.push('b.status=?'); args.push(status); }
  if (req.query.q) { filters.push('(b.reference LIKE ? OR b.full_name LIKE ? OR b.pickup LIKE ? OR b.dropoff LIKE ?)'); const q=`%${String(req.query.q).slice(0,100)}%`; args.push(q,q,q,q); }
  if (req.query.date_from) { filters.push('b.pickup_at>=?'); args.push(req.query.date_from); }
  if (req.query.date_to) { filters.push('b.pickup_at<DATE_ADD(?,INTERVAL 1 DAY)'); args.push(req.query.date_to); }
  const sortField={created:'b.created_at',pickup:'b.pickup_at',customer:'b.full_name'}[req.query.sort]||'b.created_at';
  const direction=String(req.query.direction).toLowerCase()==='asc'?'ASC':'DESC';
  const where=filters.join(' AND '), offset=(page-1)*perPage;
  const [rows,total] = await Promise.all([
    query(`SELECT b.* FROM bookings b WHERE ${where} ORDER BY ${sortField} ${direction}, b.id DESC LIMIT ? OFFSET ?`, [...args,perPage,offset]),
    queryOne(`SELECT COUNT(*) AS total FROM bookings b WHERE ${where}`,args),
  ]);
  res.json({ bookings: rows, pagination:{page,perPage,total:Number(total.total),pages:Math.max(1,Math.ceil(total.total/perPage))} });
}

async function detail(req,res) {
  const id=Number(req.params.id); if(!Number.isInteger(id)||id<1) throw ApiError.badRequest('Invalid booking id.');
  const booking=await queryOne('SELECT * FROM bookings WHERE id=?',[id]); if(!booking) throw ApiError.notFound('Booking not found.');
  const [payments,history,notes]=await Promise.all([
    query('SELECT id,file_name,mime_type,file_size,verification_status,review_note,reviewed_at,created_at FROM booking_payments WHERE booking_id=? ORDER BY id DESC',[id]),
    query('SELECT * FROM booking_status_history WHERE booking_id=? ORDER BY created_at,id',[id]),
    query('SELECT * FROM booking_admin_notes WHERE booking_id=? ORDER BY created_at DESC,id DESC',[id]),
  ]);
  res.json({booking,payments,history,notes});
}

async function setStatus(req,res) {
  const id=Number(req.params.id), next=String(req.body?.status||''), price=money(req.body?.final_price);
  if(!EDITABLE.has(next)) throw ApiError.badRequest('Invalid booking status.');
  if(Number.isNaN(price)) throw ApiError.badRequest('Final price must be a non-negative amount.');
  const booking=await queryOne('SELECT * FROM bookings WHERE id=?',[id]); if(!booking) throw ApiError.notFound('Booking not found.');
  const allowed={pending:['pending','confirmed','rejected','cancelled'],pending_payment_verification:['pending_payment_verification','payment_verified','rejected','cancelled'],payment_verified:['payment_verified','confirmed','rejected','cancelled'],confirmed:['confirmed','cancelled','completed'],rejected:['rejected'],cancelled:['cancelled'],completed:['completed']};
  if(!(allowed[booking.status]||[]).includes(next)) throw ApiError.conflict(`Cannot change a ${booking.status.replaceAll('_',' ')} booking to ${next.replaceAll('_',' ')}.`);
  if(next==='confirmed'&&booking.final_price==null&&booking.estimated_total==null&&price==null) throw ApiError.conflict('Enter a final quoted price before confirming this manually priced booking.');
  if(next==='payment_verified'&&booking.payment_method!=='bank_transfer') throw ApiError.conflict('Only bank transfer bookings can have payment verified.');
  if(next==='payment_verified'&&booking.payment_method==='bank_transfer'){const verified=await queryOne("SELECT id FROM booking_payments WHERE booking_id=? AND verification_status='verified' LIMIT 1",[id]);if(!verified)throw ApiError.conflict('Verify the bank transfer receipt before changing this status.');}
  if(booking.payment_method==='bank_transfer' && next==='confirmed') {
    const payment=await queryOne("SELECT id FROM booking_payments WHERE booking_id=? AND verification_status='verified' LIMIT 1",[id]);
    if(!payment) throw ApiError.conflict('Verify the bank transfer receipt before confirming this booking.');
  }
  if(booking.status===next && (price===null || Number(booking.final_price)===price)) return res.json({id,status:next});
  await transaction(async conn=>{
    await conn.execute('UPDATE bookings SET status=?, final_price=COALESCE(?,final_price) WHERE id=?',[next,price,id]);
    await conn.execute('INSERT INTO booking_status_history (booking_id,old_status,new_status,note,actor_id,actor_name) VALUES (?,?,?,?,?,?)',[id,booking.status,next,req.body?.note||null,req.admin.id,req.admin.name]);
  });
  if(next!==booking.status) sendBookingMail({kind:'status',booking:{...booking,status:next,final_price:price??booking.final_price},note:req.body?.note||''}).catch(e=>console.error('[mail] status notification failed:',e.message));
  res.json({id,status:next,final_price:price??booking.final_price});
}

async function payment(req,res) {
  const id=Number(req.params.id), action=String(req.body?.action||''), note=String(req.body?.note||'').slice(0,500);
  if(!['verified','rejected'].includes(action)) throw ApiError.badRequest('Payment action must be verified or rejected.');
  const pay=await queryOne('SELECT * FROM booking_payments WHERE booking_id=? ORDER BY id DESC LIMIT 1',[id]);
  const booking=await queryOne('SELECT * FROM bookings WHERE id=?',[id]);
  if(!pay||!booking) throw ApiError.notFound('Bank transfer receipt not found.');
  if(booking.status!=='pending_payment_verification'&&booking.status!=='payment_verified') throw ApiError.conflict('Payment can only be reviewed while the booking is awaiting payment verification.');
  await transaction(async conn=>{
    await conn.execute('UPDATE booking_payments SET verification_status=?,review_note=?,reviewed_by=?,reviewed_at=NOW() WHERE id=?',[action,note||null,req.admin.id,pay.id]);
    const next=action==='verified'?'payment_verified':'pending_payment_verification';
    if(booking.status!==next){
      await conn.execute('UPDATE bookings SET status=? WHERE id=?',[next,id]);
      await conn.execute('INSERT INTO booking_status_history (booking_id,old_status,new_status,note,actor_id,actor_name) VALUES (?,?,?,?,?,?)',[id,booking.status,next,note||`Payment ${action}`,req.admin.id,req.admin.name]);
    }
  });
  sendBookingMail({kind:action==='rejected'?'payment_rejected':'status',booking:{...booking,status:action==='verified'?'payment_verified':booking.status},note}).catch(e=>console.error('[mail] payment update email failed:',e.message));
  res.json({id,payment_status:action});
}

async function addNote(req,res){
  const id=Number(req.params.id), note=String(req.body?.note||'').trim();
  if(!note||note.length>5000) throw ApiError.badRequest('Enter a note up to 5,000 characters.');
  if(!await queryOne('SELECT id FROM bookings WHERE id=?',[id])) throw ApiError.notFound('Booking not found.');
  const result=await execute('INSERT INTO booking_admin_notes (booking_id,admin_id,admin_name,note) VALUES (?,?,?,?)',[id,req.admin.id,req.admin.name,note]);
  res.status(201).json({id:result.insertId,note});
}

async function receipt(req,res){
  const id=Number(req.params.id), payment=await queryOne('SELECT * FROM booking_payments WHERE id=? AND booking_id=?',[Number(req.params.receiptId),id]);
  if(!payment) throw ApiError.notFound('Receipt not found.');
  const file=path.join(PRIVATE_ROOT,path.basename(payment.stored_name));
  if(!fs.existsSync(file)) throw ApiError.notFound('Receipt file is no longer available.');
  res.setHeader('Content-Type',payment.mime_type); res.setHeader('Content-Disposition',`inline; filename="${String(payment.file_name).replace(/[\r\n"\\]/g,'_')}"`); res.setHeader('X-Content-Type-Options','nosniff');
  fs.createReadStream(file).pipe(res);
}

async function settings(req,res){
  const [rows,vehicles,locations,routePrices,bands]=await Promise.all([
    query('SELECT setting_key,setting_value FROM booking_settings'),
    query(`SELECT v.id,v.name,v.slug,v.passengers,v.suitcases,v.is_visible,c.name AS class_name
             FROM vehicles v LEFT JOIN vehicle_categories c ON c.id=v.category_id
            ORDER BY v.sort_order,v.id`),
    query('SELECT id,name,postcode,country,lat,lng,is_origin,sort_order,is_enabled FROM booking_locations ORDER BY sort_order,id'),
    query('SELECT location_id,vehicle_id,price FROM route_prices'),
    query('SELECT id,from_km,to_km,vehicle_id,mode,rate,reference_location_id,sort_order FROM distance_bands ORDER BY sort_order,from_km'),
  ]);
  const config=Object.fromEntries(rows.map(x=>[x.setting_key,x.setting_value]));
  for(const key of ['bank_details','booking_rules','email_templates']){try{config[key]=JSON.parse(config[key]||'{}');}catch{config[key]={};}}
  const pricing=await query('SELECT * FROM vehicle_pricing');
  res.json({settings:config,vehicles,pricing,locations,routePrices,bands});
}

async function saveSettings(req,res){
  const body=req.body||{}, bank=body.bank_details||{}, rules=body.booking_rules||{}, pricingRules=body.pricing_rules||{}, emailTemplates=body.email_templates||{};
  const allowed=['bank_name','account_holder','iban','swift_bic','instructions'];
  if(Object.keys(bank).some(k=>!allowed.includes(k))) throw ApiError.badRequest('Invalid bank setting.');
  if(rules.max_advance_days!==undefined && rules.max_advance_days!=='' && (!Number.isInteger(Number(rules.max_advance_days))||Number(rules.max_advance_days)<1||Number(rules.max_advance_days)>730)) throw ApiError.badRequest('Maximum advance booking period must be 1–730 days.');
  if(rules.service_radius_km!==undefined && rules.service_radius_km!=='' && (!Number.isFinite(Number(rules.service_radius_km))||Number(rules.service_radius_km)<1||Number(rules.service_radius_km)>5000)) throw ApiError.badRequest('Online pricing radius must be 1–5,000 km.');
  const surchargeKeys=['airport','night','waiting_allowance_minutes','waiting_rate','additional_stop','night_start','night_end','enable_additional_stops'];
  if(Object.keys(pricingRules).some(k=>!surchargeKeys.includes(k))) throw ApiError.badRequest('Invalid pricing setting.');
  const emailKeys=['customer_received_subject','customer_received_body','admin_new_subject','admin_new_body','status_subject','status_body','payment_rejected_subject','payment_rejected_body'];
  if(Object.keys(emailTemplates).some(k=>!emailKeys.includes(k))||Object.values(emailTemplates).some(v=>String(v).length>4000)) throw ApiError.badRequest('Invalid booking email template.');
  for(const byVehicle of Object.values(body.route_prices||{})){
    for(const raw of Object.values(byVehicle||{})) if(Number.isNaN(money(raw))) throw ApiError.badRequest('Every route price must be a number, or left empty.');
  }
  for(const band of body.distance_bands||[]) if(band.mode==='per_km'&&Number.isNaN(money(band.rate))) throw ApiError.badRequest('Every distance rate must be a number, or left empty.');
  for(const [id,row] of Object.entries(body.vehicle_pricing||{})){
    for(const key of ['base_fare','per_km_rate','minimum_fare']) if(Number.isNaN(money(row[key]))) throw ApiError.badRequest(`Invalid ${key} for vehicle ${id}.`);
  }
  await transaction(async conn=>{
    for(const [key,value] of Object.entries({bank_details:JSON.stringify(bank),booking_rules:JSON.stringify(rules),pricing_rules:JSON.stringify(pricingRules),email_templates:JSON.stringify(emailTemplates)})) await conn.execute('INSERT INTO booking_settings (setting_key,setting_value) VALUES (?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)',[key,value]);
    for(const [id,row] of Object.entries(body.vehicle_pricing||{})){
      const vehicleId=Number(id); if(!Number.isInteger(vehicleId)||vehicleId<1) continue;
      await conn.execute(`INSERT INTO vehicle_pricing (vehicle_id,base_fare,per_km_rate,minimum_fare,is_available) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE base_fare=VALUES(base_fare),per_km_rate=VALUES(per_km_rate),minimum_fare=VALUES(minimum_fare),is_available=VALUES(is_available)`,[vehicleId,money(row.base_fare),money(row.per_km_rate),money(row.minimum_fare),row.is_available?1:0]);
    }
    /* Route prices arrive as a grid: one entry per destination and class.
       Only the cells that were sent are touched, so a half-filled sheet
       never wipes the rest, and an empty cell removes that one price. */
    for(const [locationId,byVehicle] of Object.entries(body.route_prices||{})){
      const lid=Number(locationId); if(!Number.isInteger(lid)||lid<1) continue;
      for(const [vehicleId,raw] of Object.entries(byVehicle||{})){
        const vid=Number(vehicleId); if(!Number.isInteger(vid)||vid<1) continue;
        const amount=money(raw);
        if(amount===null) await conn.execute('DELETE FROM route_prices WHERE location_id=? AND vehicle_id=?',[lid,vid]);
        else await conn.execute('INSERT INTO route_prices (location_id,vehicle_id,price) VALUES (?,?,?) ON DUPLICATE KEY UPDATE price=VALUES(price)',[lid,vid,amount]);
      }
    }
    for(const band of body.distance_bands||[]){
      const id=Number(band.id); if(!Number.isInteger(id)||id<1) continue;
      if(band.mode==='per_km') await conn.execute('UPDATE distance_bands SET rate=? WHERE id=?',[money(band.rate),id]);
      else await conn.execute('UPDATE distance_bands SET reference_location_id=? WHERE id=?',[Number(band.reference_location_id)||null,id]);
    }
    for(const [locationId,enabled] of Object.entries(body.location_enabled||{})){
      const lid=Number(locationId); if(!Number.isInteger(lid)||lid<1) continue;
      await conn.execute('UPDATE booking_locations SET is_enabled=? WHERE id=?',[enabled?1:0,lid]);
    }
  });
  res.json({message:'Booking settings saved.'});
}

module.exports={list,detail,setStatus,payment,addNote,receipt,settings,saveSettings};
