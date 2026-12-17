// Reads Better Homes - Local Division listings from Property Finder and writes data.json
import { writeFileSync, readFileSync, existsSync } from 'node:fs';

const BROKER = 12158;
const SQM = 10.7639;
const HEADERS = {
  'accept': 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  'referer': 'https://www.propertyfinder.ae/en/broker/better-homes-local-division-12287'
};

async function page(cat, p) {
  const u = 'https://www.propertyfinder.ae/api/pwa/property/search?sorting.sort=featured&filters.category_id=' + cat +
    '&filters.furnished=all&pagination.limit=20&pagination.page=' + p +
    '&filters.price_type=price_type_any&filters.utilities_price_type=notSelected&filters.broker_id=' + BROKER + '&locale=en';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = await fetch(u, { headers: HEADERS });
    if (r.ok) return r.json();
    console.log('PF', cat, p, 'status', r.status, 'attempt', attempt);
    await new Promise(res => setTimeout(res, 3000 * attempt));
  }
  throw new Error('Property Finder request failed');
}

function map(p) {
  const sale = /sale/i.test(p.offering_type || '') || (p.price && p.price.period === 'sell');
  const parts = String((p.location || {}).full_name || '').split(',').map(s => s.trim()).filter(s => s && s !== 'Dubai');
  const period = (p.price || {}).period;
  const size = p.size && p.size.value ? Math.round(p.size.unit === 'sqm' ? p.size.value * SQM : p.size.value) : null;
  return {
    ref: p.reference,
    title: p.title,
    type: sale ? 'Sale' : 'Rent',
    price: (p.price || {}).value || null,
    por: !!(p.price || {}).is_hidden,
    period: period === 'monthly' ? 'month' : period === 'weekly' ? 'week' : period === 'daily' ? 'day' : 'year',
    beds: /studio/i.test(String(p.bedrooms)) ? 0 : (p.bedrooms == null || p.bedrooms === '' ? null : parseInt(p.bedrooms, 10)),
    baths: p.bathrooms == null || p.bathrooms === '' ? null : parseInt(p.bathrooms, 10),
    size,
    ptype: p.property_type,
    loc: parts.slice(0, 3).join(' · '),
    area: parts[parts.length - 1] || '',
    imgs: (p.images || []).slice(0, 4).map(i => String(i.medium || i.small || '').replace(/\/\d+x\d+\.(jpg|webp)/, '/1312x894.$1').replace(/\?.*$/, '')).filter(Boolean),
    url: p.share_url || '',
    agent: (p.agent || {}).name || '',
    avatar: (p.agent || {}).image || '',
    since: p.listed_date || null,
    // extra detail for the PDF brochure; moved to details.json below so data.json stays small
    _det: {
      desc: String(p.description || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2500),
      amen: (p.amenity_names || []).slice(0, 16),
      furn: p.furnished === 'YES' ? 'Furnished' : p.furnished === 'PARTLY' ? 'Partly furnished' : p.furnished === 'NO' ? 'Unfurnished' : '',
      plot: p.plot_size ? Math.round(p.plot_size) : null,
      status: p.completion_status === 'off_plan' ? 'Off-plan' : p.completion_status === 'completed' ? 'Ready' : '',
      permit: (p.rera && (p.rera.number || p.rera)) || '',
      phone: ((p.contact_options || []).find(c => c.type === 'phone') || {}).value || ((p.broker || {}).phone || ''),
      office: (p.broker || {}).address || '',
      imgs: (p.images || []).slice(0, 6).map(i => String(i.medium || i.small || '').replace(/\/\d+x\d+\.(jpg|webp)/, '/1312x894.$1').replace(/\?.*$/, '')).filter(Boolean)
    },
    _cat: sale ? 1 : 2,
    _type: p.property_type_id,
    _locs: String((p.location || {}).path || '').split('.').filter(Boolean).reverse(),
    _area: parts[parts.length - 1] || '',
    level: p.listing_level === 'premium' || p.is_premium ? 'premium' : (p.listing_level === 'featured' || p.is_featured ? 'featured' : '')
  };
}

const out = [];
for (const cat of [1, 2]) {
  let p = 1, pages = 1;
  do {
    const j = await page(cat, p);
    for (const l of j.listings || []) if (l.property) out.push(map(l.property));
    pages = (j.meta || {}).page_count || 1;
    p++;
  } while (p <= pages);
}
const seen = new Set();
const listings = out.filter(x => x.imgs.length && !seen.has(x.ref) && seen.add(x.ref));
if (!listings.length) throw new Error('No listings returned');

// ---------- helpers for public Property Finder pages ----------
async function nextData(url) {
  const r = await fetch(url, { headers: { ...HEADERS, accept: 'text/html' } });
  if (!r.ok) throw new Error('page ' + r.status);
  const h = await r.text();
  const m = h.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('no data');
  return JSON.parse(m[1]).props.pageProps;
}
const sleep = ms => new Promise(res => setTimeout(res, ms));
const isUs = b => /better\s*homes|betterhomes/i.test(b || '');

// ---------- lowest similar listing on the market (other agencies) for each new team listing ----------
const NEW_MS = 7 * 864e5;
const COMPS = 8; // how many similar listings from other agencies to keep per new listing
const SIZE_TOL = 0.10; // a similar listing must be within 10% of our size
// One market lookup per (category, type, beds, location) key, shared by every listing that matches it,
// so we can price-check every listing (not just new ones) without a request each. Capped to stay in budget.
const MAX_COMP_KEYS = 140;
const compCache = new Map();
let compKeys = 0;
async function rivalsFor(cat, type, beds, loc) {
  const key = cat + '|' + type + '|' + beds + '|' + loc;
  if (compCache.has(key)) return compCache.get(key);
  if (compKeys >= MAX_COMP_KEYS) return null;
  compKeys++;
  const bdr = beds == null ? '' : '&bdr[]=' + beds;
  const url = 'https://www.propertyfinder.ae/en/search?c=' + cat + '&l=' + loc + '&t=' + type + bdr + '&ob=pa';
  let out = [];
  try {
    const pp = await nextData(url);
    out = ((pp.searchResult || {}).listings || []).map(l => l.property).filter(Boolean)
      .filter(p => !isUs((p.broker || {}).name) && p.price && p.price.value && !p.price.is_hidden)
      .filter(p => cat === 1 || (p.price.period || 'yearly') === 'yearly');
  } catch (e) { console.log('compare', key, e.message); }
  await sleep(800);
  compCache.set(key, out);
  return out;
}
const mapRival = c => ({
  price: c.price.value,
  broker: (c.broker || {}).name || '',
  agent: (c.agent || {}).name || '',
  title: c.title || '',
  loc: (c.location || {}).name || '',
  size: c.size && c.size.value ? Math.round(c.size.unit === 'sqm' ? c.size.value * SQM : c.size.value) : null,
  beds: /studio/i.test(String(c.bedrooms)) ? 0 : (c.bedrooms == null || c.bedrooms === '' ? null : parseInt(c.bedrooms, 10)),
  baths: c.bathrooms == null || c.bathrooms === '' ? null : parseInt(c.bathrooms, 10),
  url: c.share_url || (c.details_path ? 'https://www.propertyfinder.ae' + c.details_path : ''),
  img: String(((c.images || [])[0] || {}).medium || ((c.images || [])[0] || {}).small || '').replace(/\?.*$/, ''),
  since: c.listed_date || null
});
for (const x of listings) {
  if (!x._type || !x._locs.length) continue;
  const recent = x.since && Date.now() - Date.parse(x.since) <= NEW_MS;
  for (const loc of x._locs.slice(0, 2)) {
    const raw = await rivalsFor(x._cat, x._type, x.beds, loc);
    if (!raw || !raw.length) continue;
    // like for like: only homes within 10% of our size (when both sizes are known)
    const L = raw.filter(p => { if (!x.size) return true; const s = p.size && p.size.value ? (p.size.unit === 'sqm' ? p.size.value * SQM : p.size.value) : 0; return s && Math.abs(s - x.size) / x.size <= SIZE_TOL; });
    if (!L.length) continue;
    const sorted = L.slice().sort((a, b) => a.price.value - b.price.value);
    x.comp = { ...mapRival(sorted[0]), count: L.length }; // single cheapest rival, for every listing (used by the HOT / overpriced flags)
    if (recent) x.comps = sorted.slice(0, COMPS).map(mapRival); // detailed rival list only for new listings, to keep data.json small
    break;
  }
}

// ---------- price history: mark a listing "Price reduced" for 14 days after its price drops ----------
const DROP_MS = 14 * 864e5;
let hist = {};
try { if (existsSync('price-history.json')) hist = JSON.parse(readFileSync('price-history.json', 'utf8')); } catch (e) {}
const histNext = {};
listings.forEach(x => {
  const h = hist[x.ref], p = x.por ? null : x.price;
  const rec = { price: p };
  if (h && h.drop && Date.now() - Date.parse(h.drop.at) < DROP_MS && p && p < h.drop.was) rec.drop = h.drop;
  if (h && h.price && p && p < h.price) rec.drop = { was: rec.drop ? rec.drop.was : h.price, at: new Date().toISOString() };
  if (rec.drop) x.drop = rec.drop;
  histNext[x.ref] = rec;
});
const histJson = JSON.stringify(histNext);
if (JSON.stringify(hist) !== histJson) writeFileSync('price-history.json', histJson);

// ---------- full photo galleries: every image from each listing's page, cached so each is fetched once ----------
const GAL_PER_RUN = 60;   // cap new gallery fetches per run so the hourly job stays in budget; the rest fill on later runs
const IMG_BASE = 'https://static.shared.propertyfinder.ae/media/images/listing/';
let gal = {};
try { if (existsSync('gallery.json')) gal = JSON.parse(readFileSync('gallery.json', 'utf8')); } catch (e) {}
let galNew = 0;
for (const x of listings) {
  if (gal[x.ref] && gal[x.ref].length) { x.imgs = gal[x.ref]; continue; } // use the cached full gallery
  if (galNew >= GAL_PER_RUN || !x.url) continue;                           // keep the 3 preview images until a later run fills this one
  galNew++;
  try {
    const r = await fetch(x.url, { headers: { ...HEADERS, accept: 'text/html' } });
    if (r.ok) {
      const html = await r.text();
      const re = /media\/images\/listing\/([A-Z0-9]+)\/([0-9a-f-]{36})\/\d+x\d+\.(?:jpg|webp)/g;
      const seenImg = new Set(), full = [];
      let m; while ((m = re.exec(html))) { const k = m[1] + '/' + m[2]; if (!seenImg.has(k)) { seenImg.add(k); full.push(IMG_BASE + k + '/1312x894.jpg'); } }
      if (full.length) { gal[x.ref] = full; x.imgs = full; }
    }
  } catch (e) { console.log('gallery', x.ref, e.message); }
  await sleep(600);
}
// drop galleries for listings no longer live, then persist
const liveSet = new Set(listings.map(x => x.ref));
Object.keys(gal).forEach(r => { if (!liveSet.has(r)) delete gal[r]; });
const galJson = JSON.stringify(gal);
let prevGal = null;
try { if (existsSync('gallery.json')) prevGal = readFileSync('gallery.json', 'utf8'); } catch (e) {}
if (prevGal !== galJson) writeFileSync('gallery.json', galJson);

// brochure details, keyed by reference, in their own file (only loaded when someone makes a brochure)
const details = {};
listings.forEach(x => { details[x.ref] = x._det; });
const detailsJson = JSON.stringify(details);
let prevDetails = null;
try { if (existsSync('details.json')) prevDetails = readFileSync('details.json', 'utf8'); } catch (e) {}
if (prevDetails !== detailsJson) { writeFileSync('details.json', detailsJson); console.log('Saved details for', listings.length, 'listings'); }

listings.forEach(x => { delete x._cat; delete x._type; delete x._locs; delete x._area; delete x._det; });
let prev = null;
try { if (existsSync('data.json')) { const o = JSON.parse(readFileSync('data.json', 'utf8')); prev = JSON.stringify({ listings: o.listings }); } } catch (e) {}
const payload = JSON.stringify({ listings });
if (prev === payload) {
  console.log('No change,', listings.length, 'listings');
} else {
  writeFileSync('data.json', JSON.stringify({ updated: new Date().toISOString(), listings }));
  console.log('Saved', listings.length, 'listings,', listings.filter(x => x.comp).length, 'market checks,', listings.filter(x => x.drop).length, 'price cuts');
}

// ---------- other Better Homes branches: lightweight stock for the browse view ----------
// These power the branch dropdown and agent search only. No galleries, market check, flags or brochures —
// those stay exclusive to the Local Division stock above. Tapping a branch listing opens it on Property Finder.
const BRANCHES = [
  { key: 'bb',       name: 'Business Bay',        id: 2465 },
  { key: 'marina',   name: 'Dubai Marina',        id: 2463 },
  { key: 'motor',    name: 'Motor City',          id: 3560 },
  { key: 'abudhabi', name: 'Abu Dhabi',           id: 2467 },
  { key: 'sharjah',  name: 'Sharjah',             id: 2468 },
  { key: 'offplan',  name: 'Off Plan',            id: 3662 },
  { key: 'lindas',   name: "Linda's Real Estate", id: 4088 },
  { key: 'crc',      name: 'CRC (Commercial)',    id: 2466, cats: [3, 4] }, // commercial: offices, retail, warehouses, land
  { key: 'pm',       name: 'Property Management',  id: 2473 }
];
const BRANCH_TTL_MS = 50 * 60 * 1000;  // refresh branch stock ~once an hour, not on every 10-minute loop
const BRANCH_PAGE_CAP = 40;            // up to ~2000 listings per branch per category — covers even the biggest
const BRANCH_SIG = JSON.stringify(BRANCHES.map(b => [b.key, b.id, b.cats || [1, 2]]));  // changes when a branch/category is added — forces an immediate refetch
let prevBr = null;
try { if (existsSync('branches.json')) prevBr = JSON.parse(readFileSync('branches.json', 'utf8')); } catch (e) {}
if (prevBr && prevBr.fetchedAt && prevBr.sig === BRANCH_SIG && (Date.now() - Date.parse(prevBr.fetchedAt) < BRANCH_TTL_MS)) {
  console.log('Branch stock still fresh (' + (prevBr.listings || []).length + ' listings), skipping this loop');
} else {
  async function branchPage(broker, cat, p) {
    const u = 'https://www.propertyfinder.ae/api/pwa/property/search?sorting.sort=featured&filters.category_id=' + cat +
      '&filters.furnished=all&pagination.limit=50&pagination.page=' + p +
      '&filters.price_type=price_type_any&filters.utilities_price_type=notSelected&filters.broker_id=' + broker + '&locale=en';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await fetch(u, { headers: HEADERS });
      if (r.ok) return r.json();
      console.log('branch', broker, cat, p, 'status', r.status);
      await sleep(2500 * attempt);
    }
    return null;
  }
  const brAll = [], brCounts = [];
  for (const b of BRANCHES) {
    const refs = new Set();
    for (const cat of (b.cats || [1, 2])) {  // residential (1,2) by default; CRC uses commercial (3,4)
      let p = 1, pages = 1;
      do {
        const j = await branchPage(b.id, cat, p);
        if (!j) break;
        for (const l of j.listings || []) {
          if (!l.property) continue;
          const m = map(l.property);
          if (!m.ref || refs.has(m.ref) || !m.imgs.length) continue;
          refs.add(m.ref);
          brAll.push({ ref: m.ref, title: m.title, type: m.type, price: m.price, por: m.por, period: m.period,
            beds: m.beds, baths: m.baths, size: m.size, ptype: m.ptype, loc: m.loc, area: m.area,
            imgs: m.imgs.slice(0, 3), url: m.url, agent: m.agent, avatar: m.avatar, since: m.since,
            level: m.level, branch: b.key });
        }
        pages = (j.meta || {}).page_count || 1;
        p++;
        await sleep(250);
      } while (p <= pages && p <= BRANCH_PAGE_CAP);
    }
    brCounts.push({ key: b.key, name: b.name, count: refs.size });
    console.log('Branch', b.name, refs.size);
  }
  // price history for branch stock → "Price reduced" for 14 days after a cut (same logic as the Local feed above)
  if (brAll.length) {
    let brHist = {};
    try { if (existsSync('branch-price-history.json')) brHist = JSON.parse(readFileSync('branch-price-history.json', 'utf8')); } catch (e) {}
    const brHistNext = {};
    brAll.forEach(x => {
      const h = brHist[x.ref], p = x.por ? null : x.price;
      const rec = { price: p };
      if (h && h.drop && Date.now() - Date.parse(h.drop.at) < DROP_MS && p && p < h.drop.was) rec.drop = h.drop;
      if (h && h.price && p && p < h.price) rec.drop = { was: rec.drop ? rec.drop.was : h.price, at: new Date().toISOString() };
      if (rec.drop) x.drop = rec.drop;
      brHistNext[x.ref] = rec; // only current refs are carried over, so stale listings prune themselves
    });
    const brHistJson = JSON.stringify(brHistNext);
    let prevBrHist = null;
    try { if (existsSync('branch-price-history.json')) prevBrHist = readFileSync('branch-price-history.json', 'utf8'); } catch (e) {}
    if (prevBrHist !== brHistJson) writeFileSync('branch-price-history.json', brHistJson);
    console.log('Branch price cuts:', brAll.filter(x => x.drop).length);
  }
  if (brAll.length) {
    writeFileSync('branches.json', JSON.stringify({
      fetchedAt: new Date().toISOString(),
      sig: BRANCH_SIG,
      branches: BRANCHES.map(b => ({ key: b.key, name: b.name })),
      counts: brCounts,
      listings: brAll
    }));
    console.log('Saved', brAll.length, 'branch listings across', BRANCHES.length, 'branches');
  } else if (prevBr) {
    console.log('Branch fetch returned nothing; keeping previous branches.json');
  }
}

// ========== Just sold / just rented BY US — from the LOCAL PIPELINE 2026 sheet ==========
// A read-only Apps Script feed shares only date, listing ref, agents, price and status (no fees, no clients).
// Each deal's photos and details come from Engage's public brochure data for that listing reference.
const PIPELINE_URL = process.env.PIPELINE_URL || 'https://script.google.com/macros/s/AKfycbw1CYsPJubQECpgNhF5R8J8UbysMeahPWH9ucfqjnbR9lSkonj3wd-g0ddkXxzReSc/exec';
const PIPE_DAYS = 60, PIPE_MAX = 20;
const PIPE_SKIP = /\bsaif\b/i;                            // left the company: kept in totals, not celebrated
// The pipeline feed hands some deals only a deal number (BH-D-) instead of the listing reference, so the TV can't
// match the property or its photos. These are the listing refs read from the LOCAL PIPELINE 2026 sheet for those deals.
const REF_FIX = {
  'BH-D-319709': 'BH-R-296103', 'BH-D-319714': 'BH-R-300433', 'BH-D-319746': 'BH-R-289166',
  'BH-D-319764': 'BH-R-291182', 'BH-D-319767': 'BH-R-300760', 'BH-D-319794': 'BH-R-300784',
  'BH-D-319802': 'BH-R-292741', 'BH-D-319813': 'BH-R-297096', 'BH-D-319812': 'BH-R-300008',
  'BH-D-319899': 'BH-R-301303', 'BH-D-319912': 'BH-R-301158'
};
// Local Division agents who may have no live listing right now (everyone with a live listing is picked up automatically)
const PIPE_EXTRA = ['Malak Chouiref', 'Mohammad Abughaush', 'Mamoun Hemora'];
await (async () => {
  let feed;
  try {
    const r = await fetch(PIPELINE_URL, { redirect: 'follow' });
    feed = await r.json();
  } catch (e) { console.log('Pipeline feed not reachable; keeping previous pipeline.json'); return; }
  if (!feed || !Array.isArray(feed.deals)) { console.log('Pipeline feed empty or not authorised yet; keeping previous pipeline.json'); return; }
  let prev = {};
  try { if (existsSync('pipeline.json')) prev = JSON.parse(readFileSync('pipeline.json', 'utf8')).cache || {}; } catch (e) {}
  // agent photos from our live listings (Property Finder avatars), matched on first + last name
  const key = n => { const w = String(n || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(x => x.length > 1); return w.length ? w[0] + ' ' + w[w.length - 1] : ''; };
  const avatars = {}, fullName = {};
  for (const x of listings) if (x.agent) { const k = key(x.agent); if (x.avatar && !avatars[k]) avatars[k] = x.avatar; if (!fullName[k]) fullName[k] = x.agent; }
  for (const n of PIPE_EXTRA) { const k = key(n); if (!fullName[k]) fullName[k] = n; }
  // "Toni Elia Abou Jaoude ( w/ Int. Refer to Simona B. )" → Toni Elia Abou Jaoude; other branches, Portfolio/PMGT, External → not ours
  const localAgent = a => { const clean = String(a || '').split('\n')[0].replace(/\(.*$/, '').trim(); const k = key(clean); return fullName[k] && !PIPE_SKIP.test(clean) ? fullName[k] : null; };
  async function engage(id) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // the public brochure endpoint only answers requests that come from Engage's own brochure page
        const r = await fetch('https://api.engageplatform.ai/api/v1/portfolio/listings/' + id + '/brochure', { headers: {
          accept: 'application/json', 'user-agent': HEADERS['user-agent'] || 'Mozilla/5.0',
          origin: 'https://app.engageplatform.ai', referer: 'https://app.engageplatform.ai/brochure/' + id } });
        if (r.status === 404) return { imgs: [], miss: Date.now() };
        if (r.status === 429) { await sleep(6000 * attempt); continue; }
        if (!r.ok) { console.log('Engage', id, 'answered', r.status); return null; }
        const d = (await r.json()).data || {}, L = d.listable || {};
        const tree = String(L.location_tree || '').split(',').map(t => t.trim()).filter(Boolean);
        return {
          title: d.title || '', ptype: L.type || '', beds: L.bedrooms, baths: L.bathrooms, size: L.size ? Math.round(L.size) : null,
          bld: tree.length > 1 ? tree[0] : '', area: tree.length ? tree[tree.length - 1] : '', loc: tree.join(' · '),
          imgs: (L.images || []).map(i => i.url).filter(Boolean).slice(0, 8)
        };
      } catch (e) { await sleep(3000); }
    }
    return null;
  }
  const cut = Date.now() - PIPE_DAYS * 864e5, cache = {}, deals = [];
  let looked = 0;
  // newest deals first, so the most recent ones always make the slideshow (the cap drops the oldest, not the newest)
  const ordered = feed.deals.slice().sort(function(a, b){ return (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0); });
  for (const d of ordered) {
    if (deals.length >= PIPE_MAX) break;
    if (!d.date || Date.parse(d.date) < cut) continue;
    if (PIPE_SKIP.test(d.sellerAgent || '') && PIPE_SKIP.test(d.buyerAgent || '')) continue;
    const agents = [...new Set([d.sellerAgent, d.buyerAgent].map(localAgent).filter(Boolean))];
    if (!agents.length) continue;
    const fref = REF_FIX[(d.ref || '').trim()] || d.ref;   // substitute the listing ref when the feed gave only a deal number
    const m = /^[A-Z]{2}-([SR])-(\d+)/i.exec(fref || '');
    if (!m) continue;
    const kind = m[1].toUpperCase() === 'R' ? 'rented' : 'sold';   // the listing reference says sale or rental
    let det = prev[fref];
    if (det && det.miss && Date.now() - det.miss > 864e5) det = null;   // re-check a missing listing once a day
    if (!det && looked < 25) { det = await engage(m[2]); looked++; await sleep(1500); }
    if (det) cache[fref] = det;
    if (!det || !det.imgs || (!det.imgs.length && !det.area)) continue;   // keep photo-less deals that still have location details (TV shows a branded area scene)
    deals.push({
      kind, date: d.date, ref: fref, price: d.price, status: d.status || '',
      agents: agents.map(a => ({ name: a, avatar: avatars[key(a)] || '' })),
      title: det.title, ptype: det.ptype, beds: det.beds, baths: det.baths, size: det.size, bld: det.bld, area: det.area, loc: det.loc, imgs: det.imgs
    });
  }
  // ---- monthly scoreboard: every deal in the sheet counts (Saif too); the top-agents row leaves him out ----
  const dubaiNow = new Date(Date.now() + 4 * 3600e3);
  const ym = (y, m) => y + '-' + String(m + 1).padStart(2, '0');
  const thisYm = ym(dubaiNow.getUTCFullYear(), dubaiNow.getUTCMonth());
  const pm = new Date(Date.UTC(dubaiNow.getUTCFullYear(), dubaiNow.getUTCMonth() - 1, 1));
  const prevYm = ym(pm.getUTCFullYear(), pm.getUTCMonth());
  const monthName = k => new Date(k + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const real = feed.deals.filter(d => d.date && /^[A-Z]{2}-/i.test(d.ref || '') && !/reference/i.test(d.ref || ''));
  const kindOf = d => { const k = /^[A-Z]{2}-([SR])-/i.exec(d.ref || ''); return k ? (k[1].toUpperCase() === 'R' ? 'lease' : 'sale') : d.kind; };
  function tally(mk) {
    const rows = real.filter(d => d.date.slice(0, 7) === mk);
    const t = { month: monthName(mk), deals: rows.length, value: 0, sales: { n: 0, value: 0 }, leases: { n: 0, value: 0 }, top: [] };
    const per = {};
    for (const d of rows) {
      const k = kindOf(d) === 'lease' ? 'leases' : 'sales', v = d.price || 0;
      t[k].n++; t[k].value += v; t.value += v;
      for (const a of new Set([d.sellerAgent, d.buyerAgent].map(localAgent).filter(Boolean))) {
        const p = per[a] || (per[a] = { name: a, avatar: avatars[key(a)] || '', n: 0, value: 0 }); p.n++; p.value += v;
      }
    }
    t.top = Object.values(per).sort((a, b) => b.n - a.n || b.value - a.value).slice(0, 6);
    return t;
  }
  const board = tally(thisYm), last = tally(prevYm);
  board.prev = { month: last.month, deals: last.deals, value: last.value };
  const json = JSON.stringify({ fetchedAt: new Date().toISOString(), board, deals, cache });
  let prevJson = null; try { if (existsSync('pipeline.json')) prevJson = readFileSync('pipeline.json', 'utf8'); } catch (e) {}
  const strip = t => t ? t.replace(/"fetchedAt":"[^"]*",/, '') : t;
  if (strip(prevJson) !== strip(json)) writeFileSync('pipeline.json', json);
  console.log('Pipeline:', deals.length, 'deals with photos (' + feed.deals.length + ' in the feed, ' + looked + ' looked up on Engage)');
})();
