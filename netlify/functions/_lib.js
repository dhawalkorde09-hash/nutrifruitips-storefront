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

async function getSettings() {
  const r = await sb('nf_settings?key=eq.store&select=value');
  const s = (Array.isArray(r.data) && r.data[0] && r.data[0].value) || {};
  return {
    brand_name: s.brand_name || 'Nutri Fruitips',
    tagline: s.tagline || 'EAT HEALTHY • LIVE HAPPY',
    upi_id: s.upi_id || process.env.UPI_ID || '',
    upi_name: s.upi_name || process.env.UPI_NAME || 'Nutri Fruitips',
    phones: Array.isArray(s.phones) && s.phones.length ? s.phones : ['8209440195', '9057202503'],
    instagram: s.instagram || '@nutri_fruitips_',
    stall_address: s.stall_address || 'Nutri Fruitips Fresh Bar',
    default_sub_days: Number(s.default_sub_days) || 30,
    default_sub_discount: Number(s.default_sub_discount ?? 10),
    offers: Array.isArray(s.offers) && s.offers.length ? s.offers : DEFAULT_OFFERS,
    category_images: (s.category_images && typeof s.category_images === 'object') ? s.category_images : {}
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
  const pl = `${c.id}.${Date.now() + 30 * 864e5}.${c.pass_hash.slice(0, 10)}`;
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

module.exports = {
  quote, calcSubPrice, sb, products, getSettings, buildUpiQr,
  json, fail, handle, crypto, hashPw, checkPw, mkToken, custFromToken, DEFAULT_OFFERS
};
