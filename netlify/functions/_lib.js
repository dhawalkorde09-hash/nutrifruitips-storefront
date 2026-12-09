const crypto = require('crypto');

const DEFAULT_OFFERS = [
  {
    id: 'offer-monthly-10',
    badge: 'MONTHLY NUTRITION PASS',
    title: '30-Day Plan. 10% OFF.',
    desc: 'Subscribe to any bowl, sandwich, shake or coffee for 30 days with live daily tracking.',
    cta: 'Explore Plans',
    theme: 'green',
    active: true
  },
  {
    id: 'offer-hp-bowls',
    badge: 'HIGH PROTEIN',
    title: '15g Protein Oats Bowls.',
    desc: 'Freshly made Banana, Apple & Mix HP Oats Bowls — pay at stall or via instant UPI QR.',
    cta: 'View Bowls',
    theme: 'gold',
    active: true
  },
  {
    id: 'offer-fresh-daily',
    badge: 'EAT HEALTHY • LIVE HAPPY',
    title: 'Fuel Your Day Naturally.',
    desc: 'Order online in seconds, skip the wait, and track every serving in your account.',
    cta: 'Order Now',
    theme: 'green',
    active: true
  }
];

const DEFAULT_CATEGORIES = [
  { id: 'cat-sandwiches', name: 'Nutri Sandwiches', short_label: 'Sandwiches', description: 'Freshly toasted, wholesome sandwiches made with nutritious fillings.', icon: '🥪', image: '', active: true, sort: 1 },
  { id: 'cat-bowls', name: 'Nutri Bowls', short_label: 'Bowls', description: 'High-protein oats & fresh fruit bowls crafted for daily energy.', icon: '🥣', image: '', active: true, sort: 2 },
  { id: 'cat-shakes', name: 'Nutri Shakes', short_label: 'Shakes', description: 'Thick, naturally delicious smoothies & protein-rich shakes.', icon: '🥤', image: '', active: true, sort: 3 },
  { id: 'cat-coffee', name: 'Coffee', short_label: 'Coffee', description: 'Rich, energizing hot & cold brews to power your day.', icon: '☕', image: '', active: true, sort: 4 },
  { id: 'cat-others', name: 'Others', short_label: 'Others', description: 'Fresh seasonal specials, salads & healthy add-ons.', icon: '🥗', image: '', active: true, sort: 5 }
];

const json = (c, b, h = {}) => ({
  statusCode: c,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...h },
  body: JSON.stringify(b)
});

const fail = (m) => Object.assign(new Error(m), { user: true });

function calcSubPrice(price, days = 30, discountPct = 10) {
  const gross = Math.round(price * days * 100) / 100;
  const discount = Math.round(gross * (discountPct / 100));
  const net = Math.max(0, Math.round((gross - discount) * 100) / 100);
  return { days, discountPct, gross, discount, net };
}

function quote(items, P) {
  if (!Array.isArray(items) || !items.length || items.length > 50) throw fail('Your cart is empty.');
  let subtotal = 0;
  let discount = 0;
  const lines = [];

  for (const it of items) {
    const p = P.find(x => x.id === it.id);
    const q = Math.floor(+it.qty);
    const plan = it.plan === 'monthly' ? 'monthly' : 'single';
    if (!p) throw fail('An item in your cart is no longer available.');
    if (!(q >= 1 && q <= 30)) throw fail('Quantity must be between 1 and 30.');
    if (plan === 'monthly' && p.sub_enabled === false) throw fail(`Monthly subscription is not available for ${p.name}.`);
    if (p.stock != null && q > p.stock) throw fail(p.stock > 0 ? `Only ${p.stock} of ${p.name} available.` : `${p.name} is currently out of stock.`);

    if (plan === 'monthly') {
      const days = Math.max(1, Math.floor(Number(p.sub_days) || 30));
      const pct = Math.max(0, Math.min(80, Number(p.sub_discount_pct ?? 10)));
      const sub = calcSubPrice(p.price, days, pct);
      subtotal += sub.gross * q;
      discount += sub.discount * q;
      lines.push({
        id: p.id, name: p.name, plan: 'monthly', unit_price: p.price,
        days, discount_pct: pct, gross: sub.gross, discount: sub.discount, price: sub.net, qty: q
      });
    } else {
      subtotal += p.price * q;
      lines.push({
        id: p.id, name: p.name, plan: 'single', unit_price: p.price,
        days: 1, discount_pct: 0, gross: p.price, discount: 0, price: p.price, qty: q
      });
    }
  }

  const total = Math.max(0, Math.round((subtotal - discount) * 100) / 100);
  return { lines, subtotal, discount, total };
}

async function sb(path, opts = {}) {
  const { SUPABASE_URL: u, SUPABASE_SERVICE_ROLE_KEY: k } = process.env;
  if (!u || !k) throw new Error('Supabase environment variables are not configured.');
  const r = await fetch(`${u}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: k,
      Authorization: `Bearer ${k}`,
      'content-type': 'application/json',
      Prefer: 'return=representation',
      ...(opts.headers || {})
    }
  });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : null };
}

async function products(all) {
  const r = await sb('nf_products?select=*&order=sort.asc,id.asc' + (all ? '' : '&active=eq.true'));
  if (!Array.isArray(r.data)) throw new Error('Supabase products query failed: ' + JSON.stringify(r.data));
  return r.data.map(x => ({ ...x.data, id: x.id, stock: x.stock, active: x.active, sort: x.sort }));
}

function normalizeCategories(rawCats, legacyImages = {}) {
  const imgs = (legacyImages && typeof legacyImages === 'object') ? legacyImages : {};
  const src = Array.isArray(rawCats) && rawCats.length ? rawCats : DEFAULT_CATEGORIES;
  return src.map((c, idx) => {
    const name = String(c.name || '').trim() || `Category ${idx + 1}`;
    return {
      id: String(c.id || ('cat-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || idx)),
      name,
      short_label: String(c.short_label || name.replace(/^Nutri\s+/i, '')).trim().slice(0, 30),
      description: String(c.description || '').trim().slice(0, 220),
      icon: String(c.icon || '🍃').trim().slice(0, 8),
      image: String(c.image || imgs[name] || '').trim().slice(0, 500),
      active: c.active !== false,
      sort: Number.isFinite(Number(c.sort)) ? Number(c.sort) : idx + 1
    };
  }).sort((a, b) => a.sort - b.sort);
}

async function getSettings() {
  const r = await sb('nf_settings?key=eq.store&select=value');
  const s = (Array.isArray(r.data) && r.data[0] && r.data[0].value) || {};
  const legacyImages = (s.category_images && typeof s.category_images === 'object') ? s.category_images : {};
  const categories = normalizeCategories(s.categories, legacyImages);
  const category_images = { ...legacyImages };
  categories.forEach(c => {
    if (c.image) category_images[c.name] = c.image;
    else delete category_images[c.name];
  });

  return {
    brand_name: s.brand_name || 'Nutri Fruitips',
    tagline: s.tagline || 'EAT HEALTHY • LIVE HAPPY',
    logo_url: s.logo_url || '/logo.jpg',
    upi_id: s.upi_id || process.env.UPI_ID || '',
    upi_name: s.upi_name || process.env.UPI_NAME || s.brand_name || 'Nutri Fruitips',
    phones: Array.isArray(s.phones) && s.phones.length ? s.phones : ['8209440195', '9057202503'],
    instagram: s.instagram || '@nutri_fruitips_',
    stall_address: s.stall_address || 'Nutri Fruitips Fresh Bar',
    default_sub_days: Number(s.default_sub_days) || 30,
    default_sub_discount: Number(s.default_sub_discount ?? 10),
    offers: Array.isArray(s.offers) ? s.offers : DEFAULT_OFFERS,
    categories,
    category_images
  };
}

async function buildUpiQr(upiId, upiName, amount, note) {
  if (!upiId || !(amount > 0)) return null;
  const link = `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(upiName || 'Nutri Fruitips')}&am=${Number(amount).toFixed(2)}&cu=INR&tn=${encodeURIComponent(note)}`;
  const qr = await require('qrcode').toString(link, { type: 'svg', margin: 1, width: 220 });
  return { link, qr, upi_id: upiId, upi_name: upiName || 'Nutri Fruitips', amount: Number(amount), note };
}

const handle = (fn) => async (e) => {
  try {
    return await fn(e);
  } catch (err) {
    if (err.user) return json(400, { error: err.message });
    console.error(err);
    return json(500, { error: 'Something went wrong. Please try again.' });
  }
};

const hmac = (p) => crypto.createHmac('sha256', process.env.ADMIN_TOKEN_SECRET).update(p).digest('base64url');
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => ({
  salt,
  hash: crypto.scryptSync(pw, salt, 32).toString('hex')
});
const checkPw = (pw, salt, hash) => {
  const a = Buffer.from(crypto.scryptSync(pw, salt, 32).toString('hex'));
  const b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const mkToken = (c) => {
  const pl = `${c.id}.${Date.now() + 365 * 864e5}.${c.pass_hash.slice(0, 10)}`;
  return pl + '.' + hmac('cust.' + pl);
};
async function custFromToken(t) {
  const [id, exp, pv, sig] = String(t || '').split('.');
  if (!sig || +exp < Date.now() || !/^[0-9a-f-]{36}$/.test(id)) return null;
  const a = Buffer.from(hmac(`cust.${id}.${exp}.${pv}`));
  const b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const c = ((await sb(`nf_customers?id=eq.${id}&select=*`)).data || [])[0];
  return c && c.pass_hash.slice(0, 10) === pv ? c : null;
}

async function getReviews() {
  const r = await sb('nf_settings?key=eq.reviews&select=value');
  const v = Array.isArray(r.data) && r.data[0] && r.data[0].value;
  return Array.isArray(v) ? v : [];
}

async function saveReviews(list) {
  const r = await sb('nf_settings?on_conflict=key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ key: 'reviews', value: list, updated_at: new Date().toISOString() })
  });
  if (r.status >= 400) throw new Error('Failed to save reviews');
  return list;
}

module.exports = {
  quote, calcSubPrice, sb, products, getSettings, getReviews, saveReviews, buildUpiQr,
  json, fail, handle, crypto, hashPw, checkPw, mkToken, custFromToken,
  DEFAULT_OFFERS, DEFAULT_CATEGORIES, normalizeCategories
};
