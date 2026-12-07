const { quote, sb, products, getSettings, buildUpiQr, json, fail, handle, crypto, custFromToken } = require('./_lib');

const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const mkRef = (prefix = 'NF') =>
  prefix + Array.from(crypto.randomBytes(5), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

exports.handler = handle(async (e) => {
  if (e.httpMethod === 'GET') {
    const [P, settings] = await Promise.all([products(false), getSettings()]);
    return json(200, {
      products: P,
      store: {
        brand_name: settings.brand_name,
        tagline: settings.tagline,
        phones: settings.phones,
        instagram: settings.instagram,
        stall_address: settings.stall_address,
        online_upi_enabled: !!settings.upi_id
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
      name,
      mobile,
      notes,
      payment_method,
      payment_status: 'Pending',
      order_status: 'Pending',
      ...(cust && { customer_id: cust.id }),
      ref: orderRef,
      idem_key: b.key,
      items: q.lines,
      subtotal: q.subtotal,
      discount: q.discount,
      total: q.total,
      history: [{
        at: new Date().toISOString(),
        event: `Order placed (${payment_method === 'online' ? 'Online UPI' : 'Pay at Stall'})`
      }]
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
        // Automatically create a 30-day Subscription Tracker for every Monthly Subscription item!
        if (l.plan === 'monthly') {
          for (let i = 0; i < l.qty; i++) {
            const subRef = mkRef('NFS');
            const subRow = {
              ref: subRef,
              order_ref: orderRef,
              ...(cust && { customer_id: cust.id }),
              customer_name: name,
              mobile,
              product_id: l.id,
              product_name: l.name,
              unit_price: l.unit_price,
              total_days: l.days,
              discount_pct: l.discount_pct,
              gross_amount: l.gross,
              discount_amount: l.discount,
              net_amount: l.price,
              payment_method,
              payment_status: 'Pending',
              status: 'Pending Activation',
              days_log: []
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
      pay = await buildUpiQr(settings.upi_id, settings.upi_name, +d.total, `NutriFruitips ${d.ref}`);
    }

    return json(200, {
      ref: d.ref,
      payment_method: d.payment_method,
      payment_status: d.payment_status,
      order_status: d.order_status,
      lines: d.items,
      subtotal: +d.subtotal,
      discount: +d.discount,
      total: +d.total,
      customer: { name: d.name, mobile: d.mobile, notes: d.notes },
      subscriptions: createdSubs.map(s => ({ ref: s.ref, product_name: s.product_name, total_days: s.total_days, status: s.status })),
      pay
    });
  }

  if (b.action === 'submit_utr') {
    const ref = clean(b.ref, 20).toUpperCase();
    const mobile = clean(b.mobile, 10);
    const utr = clean(b.utr, 40);
    if (!/^[A-Z0-9]+$/.test(ref) || !/^\d{10}$/.test(mobile)) throw fail('Invalid order reference or mobile.');
    if (utr.length < 6) throw fail('Please enter a valid UPI Transaction ID / UTR.');
    const cur = ((await sb(`nf_orders?ref=eq.${ref}&mobile=eq.${mobile}&select=*`)).data || [])[0];
    if (!cur) throw fail('Order not found.');
    const history = [...(cur.history || []), { at: new Date().toISOString(), event: `Customer submitted UPI UTR: ${utr}` }];
    await sb(`nf_orders?id=eq.${cur.id}`, { method: 'PATCH', body: JSON.stringify({ utr, history }) });
    return json(200, { ok: true, utr });
  }

  if (b.action === 'lookup') {
    const ref = clean(b.ref, 20).toUpperCase();
    const mobile = clean(b.mobile, 10);
    if (!/^\d{10}$/.test(mobile)) throw fail('Enter your 10-digit mobile number.');

    const settings = await getSettings();
    let order = null;
    let subscriptions = [];

    if (ref && ref.startsWith('NFS')) {
      const sr = await sb(`nf_subscriptions?ref=eq.${ref}&mobile=eq.${mobile}&select=*`);
      subscriptions = sr.data || [];
      if (subscriptions[0]) {
        const or = await sb(`nf_orders?ref=eq.${subscriptions[0].order_ref}&mobile=eq.${mobile}&select=*`);
        order = (or.data || [])[0] || null;
      }
    } else if (ref) {
      const or = await sb(`nf_orders?ref=eq.${ref}&mobile=eq.${mobile}&select=*`);
      order = (or.data || [])[0] || null;
      if (order) {
        const sr = await sb(`nf_subscriptions?order_ref=eq.${order.ref}&mobile=eq.${mobile}&select=*&order=created_at.desc`);
        subscriptions = sr.data || [];
      }
    } else {
      // Allow lookup by mobile alone to view active subscriptions & recent order
      const [sr, or] = await Promise.all([
        sb(`nf_subscriptions?mobile=eq.${mobile}&select=*&order=created_at.desc&limit=10`),
        sb(`nf_orders?mobile=eq.${mobile}&select=*&order=created_at.desc&limit=5`)
      ]);
      subscriptions = sr.data || [];
      order = (or.data || [])[0] || null;
    }

    if (!order && !subscriptions.length) throw fail('No orders or subscriptions found for these details.');

    let pay = null;
    if (order) {
      const amount = +(order.final_amount ?? order.total);
      if (order.payment_method === 'online' && settings.upi_id && order.payment_status === 'Pending' && !['Cancelled', 'Completed'].includes(order.order_status) && amount > 0) {
        pay = await buildUpiQr(settings.upi_id, settings.upi_name, amount, `NutriFruitips ${order.ref}`);
      }
      order = {
        ref: order.ref,
        name: order.name,
        payment_method: order.payment_method,
        payment_status: order.payment_status,
        order_status: order.order_status,
        utr: order.utr,
        items: order.items,
        amount,
        history: order.history || [],
        created_at: order.created_at
      };
    }

    return json(200, { order, subscriptions, pay });
  }

  throw fail('Unknown action');
});
