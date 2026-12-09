const { quote, sb, products, getSettings, getReviews, buildUpiQr, json, fail, handle, crypto, custFromToken } = require('./_lib');

const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const mkRef = (prefix = 'NF') =>
  prefix + Array.from(crypto.randomBytes(5), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

exports.handler = handle(async (e) => {
  if (e.httpMethod === 'GET') {
    const [P, settings, allReviews] = await Promise.all([products(false), getSettings(), getReviews()]);
    const allCats = settings.categories || [];
    const activeCats = allCats.filter(c => c.active !== false);
    const hiddenCatNames = new Set(allCats.filter(c => c.active === false).map(c => c.name));
    const visibleProducts = P.filter(p => !hiddenCatNames.has(p.category));
    const visibleReviews = (allReviews || [])
      .filter(r => r.hidden !== true)
      .map(r => ({
        id: r.id,
        product_id: r.product_id,
        customer_name: r.customer_name,
        rating: Number(r.rating) || 5,
        comment: r.comment,
        date: r.date,
        order_ref: r.order_ref
      }));

    return json(200, {
      products: visibleProducts,
      reviews: visibleReviews,
      store: {
        brand_name: settings.brand_name,
        tagline: settings.tagline,
        logo_url: settings.logo_url || '/logo.jpg',
        phones: settings.phones,
        instagram: settings.instagram,
        stall_address: settings.stall_address,
        online_upi_enabled: !!settings.upi_id,
        offers: (settings.offers || []).filter(o => o.active !== false),
        categories: activeCats,
        category_images: settings.category_images || {}
      }
    }, { 'cache-control': 'public, max-age=15' });
  }

  if (e.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  const b = JSON.parse(e.body || '{}');

  if (b.action === 'quote') {
    return json(200, quote(b.items, await products(false)));
  }

  if (b.action === 'create') {
    if (!process.env.ADMIN_TOKEN_SECRET) throw new Error('Auth not configured.');
    const cust = await custFromToken(b.token);
    if (!cust) return json(401, { error: 'Please log in or register before placing an order.' });

    const c = b.customer || {};
    const name = clean(c.name || cust.name, 80);
    const mobile = clean(cust.mobile, 10);
    const notes = clean(c.notes, 300) || null;
    const payment_method = b.payment_method === 'online' ? 'online' : 'stall';

    if (name.length < 2) throw fail('Please enter your full name.');
    if (!/^[6-9]\d{9}$/.test(mobile)) throw fail('Invalid account mobile number.');
    if (!/^[\w-]{12,64}$/.test(b.key || '')) throw fail('Invalid request key. Please refresh and try again.');

    const [P, settings] = await Promise.all([products(false), getSettings()]);
    if (payment_method === 'online' && !settings.upi_id) {
      throw fail('Online UPI payment is not configured yet. Please choose Pay at Stall.');
    }

    const q = quote(b.items, P);
    const orderRef = mkRef('NF');

    const row = {
      name, mobile, notes, payment_method,
      payment_status: 'Pending',
      order_status: 'Pending',
      customer_id: cust.id,
      ref: orderRef,
      idem_key: b.key,
      items: q.lines,
      subtotal: q.subtotal,
      discount: q.discount,
      total: q.total,
      history: [{ at: new Date().toISOString(), event: `Order placed (${payment_method === 'online' ? 'Online UPI' : 'Pay at Stall'})` }]
    };

    let r = await sb('nf_orders', { method: 'POST', body: JSON.stringify(row) });
    let createdSubs = [];

    if (r.status === 409) {
      r = await sb(`nf_orders?idem_key=eq.${encodeURIComponent(b.key)}`);
    } else if (r.status === 201) {
      for (const l of q.lines) {
        const p = P.find(x => x.id === l.id);
        if (p && p.stock != null) {
          await sb(`nf_products?id=eq.${encodeURIComponent(p.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ stock: Math.max(0, p.stock - l.qty) })
          });
        }
        if (l.plan === 'monthly') {
          for (let i = 0; i < l.qty; i++) {
            const subRef = mkRef('NFS');
            const subRow = {
              ref: subRef, order_ref: orderRef, customer_id: cust.id,
              customer_name: name, mobile, product_id: l.id, product_name: l.name,
              unit_price: l.unit_price, total_days: l.days, discount_pct: l.discount_pct,
              gross_amount: l.gross, discount_amount: l.discount, net_amount: l.price,
              payment_method, payment_status: 'Pending', status: 'Pending Activation', days_log: []
            };
            const sr = await sb('nf_subscriptions', { method: 'POST', body: JSON.stringify(subRow) });
            if (Array.isArray(sr.data) && sr.data[0]) createdSubs.push(sr.data[0]);
          }
        }
      }
    }

    if (!Array.isArray(r.data) || !r.data[0]) throw new Error('Order insert failed ' + r.status);
    const d = r.data[0];

    let pay = null;
    if (d.payment_method === 'online' && settings.upi_id && d.total > 0) {
      pay = await buildUpiQr(settings.upi_id, settings.upi_name, +d.total, `${settings.brand_name} ${d.ref}`);
    }

    return json(200, {
      ref: d.ref, payment_method: d.payment_method, payment_status: d.payment_status,
      order_status: d.order_status, lines: d.items, subtotal: +d.subtotal,
      discount: +d.discount, total: +d.total,
      customer: { name: d.name, mobile: d.mobile, notes: d.notes },
      subscriptions: createdSubs.map(s => ({ ref: s.ref, product_name: s.product_name, total_days: s.total_days, status: s.status })),
      pay
    });
  }

  if (b.action === 'submit_utr') {
    const cust = await custFromToken(b.token);
    if (!cust) return json(401, { error: 'Please log in first.' });
    const ref = clean(b.ref, 20).toUpperCase();
    const utr = clean(b.utr, 40);
    if (!/^[A-Z0-9]+$/.test(ref)) throw fail('Invalid order reference.');
    if (utr.length < 6) throw fail('Please enter a valid UPI Transaction ID / UTR.');
    const cur = ((await sb(`nf_orders?ref=eq.${ref}&mobile=eq.${cust.mobile}&select=*`)).data || [])[0];
    if (!cur) throw fail('Order not found.');
    const history = [...(cur.history || []), { at: new Date().toISOString(), event: `Customer submitted UPI UTR: ${utr}` }];
    await sb(`nf_orders?id=eq.${cur.id}`, { method: 'PATCH', body: JSON.stringify({ utr, history }) });
    return json(200, { ok: true, utr });
  }

  throw fail('Unknown action');
});
