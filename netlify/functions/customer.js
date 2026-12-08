const { sb, json, fail, handle, getSettings, buildUpiQr, hashPw, checkPw, mkToken, custFromToken } = require('./_lib');

const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const pwOk = (p) => typeof p === 'string' && p.length >= 6 && p.length <= 100;
const wait = (ms) => new Promise(r => setTimeout(r, ms));

exports.handler = handle(async (e) => {
  if (e.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!process.env.ADMIN_TOKEN_SECRET) throw new Error('Not configured');
  const b = JSON.parse(e.body || '{}');
  const mobile = clean(b.mobile, 10).replace(/\D/g, '');

  if (b.action === 'register') {
    const name = clean(b.name, 80);
    if (name.length < 2) throw fail('Enter your full name.');
    if (!/^[6-9]\d{9}$/.test(mobile)) throw fail('Enter a valid 10-digit mobile number.');
    if (!pwOk(b.password)) throw fail('Password must be at least 6 characters.');
    const { salt, hash } = hashPw(b.password);
    const r = await sb('nf_customers', { method: 'POST', body: JSON.stringify({ name, mobile, pass_salt: salt, pass_hash: hash }) });
    if (r.status === 409) throw fail('This mobile number is already registered. Please log in.');
    if (!Array.isArray(r.data) || !r.data[0]) throw new Error('Register failed ' + r.status);
    return json(200, { token: mkToken(r.data[0]), name, mobile });
  }

  if (b.action === 'login') {
    await wait(300);
    const c = /^\d{10}$/.test(mobile) ? ((await sb(`nf_customers?mobile=eq.${mobile}&select=*`)).data || [])[0] : null;
    if (!c || typeof b.password !== 'string' || !checkPw(b.password.slice(0, 100), c.pass_salt, c.pass_hash)) {
      throw fail('Incorrect mobile number or password.');
    }
    return json(200, { token: mkToken(c), name: c.name, mobile: c.mobile });
  }

  const c = await custFromToken(b.token);
  if (!c) return json(401, { error: 'Please log in again.' });

  if (b.action === 'me') {
    const [ordersRes, subsRes, settings] = await Promise.all([
      sb(`nf_orders?or=(customer_id.eq.${c.id},mobile.eq.${c.mobile})&select=ref,order_status,payment_method,payment_status,utr,total,final_amount,items,created_at&order=created_at.desc&limit=50`),
      sb(`nf_subscriptions?or=(customer_id.eq.${c.id},mobile.eq.${c.mobile})&select=*&order=created_at.desc&limit=30`),
      getSettings()
    ]);

    const rawOrders = Array.isArray(ordersRes.data) ? ordersRes.data : [];
    const orders = await Promise.all(rawOrders.map(async (o) => {
      const amt = +(o.final_amount ?? o.total);
      let pay = null;
      if (o.payment_method === 'online' && o.payment_status === 'Pending' && !['Cancelled', 'Completed'].includes(o.order_status) && settings.upi_id && amt > 0) {
        pay = await buildUpiQr(settings.upi_id, settings.upi_name, amt, `${settings.brand_name} ${o.ref}`);
      }
      return { ...o, amount: amt, pay };
    }));

    return json(200, {
      name: c.name,
      mobile: c.mobile,
      token: mkToken(c), // Sliding session refresh so customers stay logged in
      orders,
      subscriptions: Array.isArray(subsRes.data) ? subsRes.data : []
    });
  }

  if (b.action === 'change_password') {
    await wait(300);
    if (typeof b.old !== 'string' || !checkPw(b.old.slice(0, 100), c.pass_salt, c.pass_hash)) {
      throw fail('Your current password is incorrect.');
    }
    if (!pwOk(b.password)) throw fail('New password must be at least 6 characters.');
    const { salt, hash } = hashPw(b.password);
    await sb(`nf_customers?id=eq.${c.id}`, { method: 'PATCH', body: JSON.stringify({ pass_salt: salt, pass_hash: hash }) });
    return json(200, { token: mkToken({ id: c.id, pass_hash: hash }) });
  }

  throw fail('Unknown action');
});
