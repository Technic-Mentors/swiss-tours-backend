/**
 * Fills in the coordinates of the booking locations from OpenStreetMap.
 *
 *   node scripts/geocode-locations.js          # only the ones still empty
 *   node scripts/geocode-locations.js --all    # every one, overwriting
 *
 * The coordinates are only used to draw the map and to work out a distance
 * for a pair of listed places with no fixed price between them. No fare
 * depends on them, so a location left without coordinates costs nothing -
 * it simply shows no map.
 *
 * Nominatim allows about one request a second, so this waits between each.
 * Thirty locations take roughly half a minute.
 */
'use strict';

const { pool, query } = require('../config/db');

const ENDPOINT = 'https://nominatim.openstreetmap.org/search';
const GAP_MS = 1200;
const all = process.argv.includes('--all');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function lookup(location) {
  /* Postcode and country narrow it down: there is a Baden in Germany too,
     and more than one Lausanne in the world. */
  const parts = [location.name, location.postcode].filter(Boolean).join(' ');
  const url = new URL(ENDPOINT);
  url.searchParams.set('q', parts);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '1');
  if (location.country) url.searchParams.set('countrycodes', String(location.country).toLowerCase());

  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'SwissTourTransferBooking/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Nominatim returned ${response.status}`);

  const [hit] = await response.json();
  return hit ? { lat: Number(hit.lat), lng: Number(hit.lon), label: hit.display_name } : null;
}

(async () => {
  const where = all ? '' : 'WHERE lat IS NULL OR lng IS NULL';
  const locations = await query(`SELECT id,name,postcode,country,lat,lng FROM booking_locations ${where} ORDER BY sort_order,id`);

  if (!locations.length) {
    console.log('Every location already has coordinates. Use --all to refresh them.');
    await pool.end();
    return;
  }

  console.log(`Looking up ${locations.length} location${locations.length === 1 ? '' : 's'}...\n`);
  let found = 0;
  let missed = 0;

  for (const location of locations) {
    try {
      const hit = await lookup(location);
      if (hit) {
        await query('UPDATE booking_locations SET lat=?, lng=? WHERE id=?', [hit.lat, hit.lng, location.id]);
        console.log(`  ${location.name.padEnd(16)} ${hit.lat.toFixed(4)}, ${hit.lng.toFixed(4)}   ${hit.label.slice(0, 60)}`);
        found += 1;
      } else {
        console.log(`  ${location.name.padEnd(16)} no match - left empty`);
        missed += 1;
      }
    } catch (err) {
      console.log(`  ${location.name.padEnd(16)} failed: ${err.message}`);
      missed += 1;
    }
    await sleep(GAP_MS);
  }

  console.log(`\n${found} located${missed ? `, ${missed} left without coordinates` : ''}.`);
  await pool.end();
})().catch(async (err) => {
  console.error('\nGeocoding failed:', err.message);
  await pool.end();
  process.exit(1);
});
