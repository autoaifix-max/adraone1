'use strict';
/** ADRA HTTP handler. Exported as a callable handler for Vercel
 * (api/index.js) and run directly for local dev (`npm start`).
 * Importing this module does NOT listen and does NOT open the DB:
 * DB connect + schema + seed happen lazily, once, on first request. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDb, now, isProduction } = require('./db');
const { seed, needsSetup, completeSetup, ensureCatalog } = require('./seed');
const { login, changePassword, hashPassword, userFromToken, sessionCookie, tokenFromCookieHeader, SESSION_COOKIE } = require('./auth');
const { runAgent } = require('./agents');
const { audit } = require('./audit');
const mv = require('./movement');
const ops = require('./ops');
const growth = require('./growth');
const smart = require('./smart');
const apps = require('./apps');
const ai = require('./ai');
const delivery = require('./delivery');
const courierApp = require('./courier-app');
const push = require('./push');
const authority = require('./authority');
const restaurant = require('./restaurant');
const platform = require('./platform');
const modern = require('./modern');
const launch = require('./launch');
const marketing = require('./marketing');
const crm = require('./crm');
const storePlus = require('./store-plus');
const owner = require('./owner');
const opsPlus = require('./ops-plus');
const labAccess = require('./lab-access');
const x20System = require('./x20-system');
const x20Store = require('./x20-store');
const x20Courier = require('./x20-courier');
const x20Lab = require('./x20-lab');
const fieldBest = require('./field-best');
const ideas15 = require('./ideas15');
const { toCsv, toXlsx, toCsvRows, toXlsxRows } = require('./exporter');
const { backupDb, verifyBackup, POSTGRES_BACKUP_MSG } = require('./backup');
const { createLoginLimiter } = require('./ratelimit');
const { storeIconPng, storeSplashPng, logoJpeg, ICON_SIZES, SPLASH_SIZES } = require('./store-icons');

const PUB = path.join(__dirname, '..', 'public');
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript', '.css':'text/css',
  '.json':'application/json', '.webmanifest':'application/manifest+json', '.svg':'image/svg+xml', '.png':'image/png' };

function securityHeaders(env = process.env) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://tile.openstreetmap.org; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    'Permissions-Policy': 'camera=(self), geolocation=(self), payment=()',
  };
  if (isProduction(env)) h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return h;
}
function send(res, code, body, type = 'application/json; charset=utf-8', headers = {}, env = process.env) {
  res.writeHead(code, { 'Content-Type': type, ...securityHeaders(env), ...headers });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => {
      d += c;
      if (d.length > 12e6) { const e = new Error('حجم الطلب كبير جداً'); e.code = 'TOO_LARGE'; reject(e); req.destroy(); }
    });
    req.on('end', () => resolve(d));
    req.on('error', reject);
  });
}
const json = async req => JSON.parse(await readBody(req) || '{}');
function clientIp(req, env) {
  // Behind Vercel's proxy the socket address is the proxy; trust the first
  // X-Forwarded-For hop only in production, never from local clients.
  if (isProduction(env) && req.headers['x-forwarded-for'])
    return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}
function requestToken(req) {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return bearer || tokenFromCookieHeader(req.headers.cookie);
}

/** Build a handler around an already-open db (tests / local embedding). */
function createHandler({ db, env = process.env, limiter = createLoginLimiter() } = {}) {
  const authed = req => userFromToken(db, requestToken(req));
  return async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const q = Object.fromEntries(url.searchParams);
      /* Store PWA PNG icons + iOS splash (generated, immutable cache).
         iOS ignores SVG home-screen icons; see src/store-icons.js. */
      const iconM = url.pathname.match(/^\/api\/store\/icon\/(\d+)(?:-(maskable))?\.png$/);
      if (iconM && req.method === 'GET' && ICON_SIZES.includes(Number(iconM[1])))
        return send(res, 200, storeIconPng(Number(iconM[1]), !!iconM[2]), 'image/png',
          { 'Cache-Control': 'public, max-age=31536000, immutable' }, env);
      if (url.pathname === '/api/brand/logo.jpg' && req.method === 'GET')
        return send(res, 200, logoJpeg(), 'image/jpeg',
          { 'Cache-Control': 'public, max-age=31536000, immutable' }, env);
      const splashM = url.pathname.match(/^\/api\/store\/splash\/(\d+)x(\d+)\.png$/);
      if (splashM && req.method === 'GET'
          && SPLASH_SIZES.some(([w, h]) => w === Number(splashM[1]) && h === Number(splashM[2])))
        return send(res, 200, storeSplashPng(Number(splashM[1]), Number(splashM[2])), 'image/png',
          { 'Cache-Control': 'public, max-age=31536000, immutable' }, env);
      if (url.pathname === '/api/setup/status' && req.method === 'GET')
        return send(res, 200, { needsSetup: await needsSetup(db) }, undefined, {}, env);
      if (url.pathname === '/api/setup' && req.method === 'POST') {
        const key = `${clientIp(req, env)}|setup`;
        const gate = limiter.check(key);
        if (!gate.allowed)
          return send(res, 429, { error: 'محاولات إعداد كثيرة؛ انتظر ثم حاول مجدداً' },
            'application/json; charset=utf-8', { 'Retry-After': String(gate.retryAfterSeconds) }, env);
        try {
          const body = await json(req);
          const r = await completeSetup(db, {
            ADRA_ADMIN_PASSWORD: body.adminPassword,
            ADRA_FAKHRIYAH_PASSWORD: body.fakhriyahPassword,
            ADRA_QADISIYAH_PASSWORD: body.qadisiyahPassword,
          });
          limiter.recordSuccess(key);
          await audit(db, { orgId: r.orgId, userId: r.users.owner, action: 'setup.complete' });
          return send(res, 201, { ok: true }, undefined, {}, env);
        } catch (e) { limiter.recordFailure(key); throw e; }
      }
      if (url.pathname === '/api/login/branches' && req.method === 'GET') {
        // Public branch picker for login: city/branch/username only, no
        // phones or personal data. Owner keeps his existing login.
        // No seed() here: the default handler seeds once per cold start;
        // re-seeding per request cost ~5.7s live (dozens of Neon round-trips)
        // and made the login screen crawl exactly when staff sign in.
        const org = await db.prepare("SELECT id FROM organizations WHERE slug='durat-alenab'").get();
        const [rows, cfgRow] = org ? await Promise.all([
          db.prepare('SELECT id,name_ar,city,slug FROM branches WHERE org_id=? ORDER BY id').all(org.id),
          db.prepare("SELECT value FROM settings WHERE org_id=? AND key='branch_settings_json'").get(org.id)]) : [[], null];
        let cfg={}; try{cfg=JSON.parse(cfgRow?.value||'{}');}catch(e){}
        return send(res, 200, { branches: rows.map(b=>({ id:b.id, name_ar:b.name_ar, city:b.city, slug:b.slug,
          district:cfg[b.id]?.district||null, username:cfg[b.id]?.username||null,
          lab_name:cfg[b.id]?.lab_name||null, coming_soon:cfg[b.id]?.coming_soon===true })),
          note:'المالك يدخل بحسابه الحالي؛ حساب الفرع admin.<branch> ينشئه المالك بكلمة مرور يختارها، ولا توجد كلمة مرور افتراضية.' },
          undefined, { 'Cache-Control': 'public, max-age=60, stale-while-revalidate=300' }, env);
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        const { email, password } = await json(req);
        const key = `${clientIp(req, env)}|${String(email || '').trim().toLowerCase()}`;
        const gate = limiter.check(key);
        if (!gate.allowed)
          return send(res, 429, { error: 'محاولات دخول كثيرة؛ انتظر ثم حاول مجدداً' },
            'application/json; charset=utf-8', { 'Retry-After': String(gate.retryAfterSeconds) }, env);
        const r = await login(db, email, password);
        if (!r) {
          limiter.recordFailure(key);
          return send(res, 401, { error: 'بيانات دخول غير صحيحة' }, undefined, {}, env);
        }
        limiter.recordSuccess(key);
        await audit(db, { orgId: r.user.org_id, userId: r.user.id, action: 'auth.login' });
        // Bearer token in body (existing clients) + HttpOnly cookie (browser).
        return send(res, 200, r, undefined, { 'Set-Cookie': sessionCookie(r.token, env) }, env);
      }

      /* ---- public customer store + WhatsApp webhook (no login) ---- */
      if (url.pathname === '/api/store/catalog' && req.method === 'GET') {
        if (!q.restaurant) await ensureCatalog(db).catch(()=>{});
        // Public catalog (no personal data): short edge cache cuts the
        // Frankfurt DB round-trips; prices/availability are re-validated
        // server-side at order time, so 30s staleness cannot mis-sell.
        return send(res, 200, await ops.storeCatalog(db, q.restaurant||null), undefined,
          { 'Cache-Control': 'public, max-age=30, stale-while-revalidate=120' }, env);
      }
      if (url.pathname === '/api/store/availability' && req.method === 'GET') {
        const oid = (await ops.orgBySlug(db, q.restaurant||null))?.id;
        if (!oid) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
        return send(res, 200, await x20Store.branchAvailability(db, oid, Number(q.branch_id||0), { date: q.date||undefined }), undefined, {}, env);
      }
      if (url.pathname === '/api/store/payment-methods' && req.method === 'GET') {
        const oid = (await ops.orgBySlug(db, q.restaurant||null))?.id;
        if (!oid) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
        return send(res, 200, await x20Store.paymentMethodsStatus(db, oid, env), undefined, {}, env);
      }
      if (url.pathname === '/api/store/recovery-consent' && req.method === 'POST') {
        const body = await json(req);
        const oid = (body.restaurant_slug ? await ops.orgBySlug(db, body.restaurant_slug) : await ops.orgBySlug(db, null))?.id;
        if (!oid) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
        return send(res, 201, await x20Store.registerRecoveryConsent(db, oid, body), undefined, {}, env);
      }
      const prodImgM = url.pathname.match(/^\/api\/store\/products\/(\d+)\/image$/);
      if (prodImgM && req.method === 'GET') {
        const img = await launch.publicProductImage(db, Number(prodImgM[1]), q.restaurant || null);
        if (!img) return send(res, 404, { error: 'لا صورة لهذا المنتج' }, undefined, {}, env);
        return send(res, 200, img.data, img.mime,
          { 'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
            'ETag': `"${img.size}-${Date.parse(img.updated_at) || 0}"`,
            'Content-Disposition': `inline; filename="${img.filename.replace(/[^\w.\-]/g, '_')}"` }, env);
      }
      const prodVidM = url.pathname.match(/^\/api\/store\/products\/(\d+)\/video$/);
      if (prodVidM && req.method === 'GET') {
        const vid = await launch.publicProductVideo(db, Number(prodVidM[1]), q.restaurant || null);
        if (!vid) return send(res, 404, { error: 'لا فيديو لهذا المنتج' }, undefined, {}, env);
        return send(res, 200, vid.data, vid.mime,
          { 'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
            'ETag': `"${vid.size}-${Date.parse(vid.updated_at) || 0}"`,
            'Content-Disposition': `inline; filename="${vid.filename.replace(/[^\w.\-]/g, '_')}"` }, env);
      }
      if (url.pathname === '/api/store/orders' && req.method === 'POST') {
        const key = `${clientIp(req, env)}|store-order`;
        const gate = limiter.check(key);
        if (!gate.allowed) return send(res, 429, { error: 'طلبات كثيرة؛ انتظر ثم حاول مجدداً' }, undefined, {}, env);
        try { const body = await json(req);
          const storeOrg = body.restaurant_slug ? await ops.orgBySlug(db, body.restaurant_slug) : null;
          if (body.restaurant_slug && !storeOrg) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
          const r = await ops.createOrder(db, { ...body, channel: 'store', org_id: storeOrg?.id||null });
          limiter.recordSuccess(key);
          return send(res, 201, r, undefined, {}, env);
        } catch (e) { limiter.recordFailure(key); throw e; }
      }
      if (url.pathname === '/api/store/push/config' && req.method === 'GET') {
        const oid = (await ops.orgBySlug(db, q.restaurant||null))?.id;
        if (!oid) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
        return send(res, 200, await push.storePushConfig(db, oid, env), undefined, {}, env);
      }
      if (['/api/store/push/subscribe','/api/store/push/unsubscribe','/api/store/push/test']
          .includes(url.pathname) && req.method === 'POST') {
        const key = `${clientIp(req, env)}|store-push`;
        const gate = limiter.check(key);
        if (!gate.allowed) return send(res, 429, { error: 'محاولات كثيرة؛ انتظر ثم حاول مجدداً' }, undefined, {}, env);
        try {
          const body = await json(req);
          const oid = (await ops.orgBySlug(db, body.restaurant_slug||null))?.id;
          if (!oid) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
          const r = url.pathname.endsWith('/subscribe') ? await push.subscribeStore(db, oid, body)
            : url.pathname.endsWith('/unsubscribe') ? await push.unsubscribeStore(db, oid, body)
            : await push.testStorePush(db, oid, body, env);
          limiter.recordSuccess(key);
          return send(res, 200, r, undefined, {}, env);
        } catch (e) { limiter.recordFailure(key); throw e; }
      }
      if (url.pathname === '/api/store/incentives' && req.method === 'GET') {
        const oid = (await ops.orgBySlug(db, q.restaurant||null))?.id;
        if (!oid) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
        return send(res, 200, await marketing.storeIncentives(db, oid, await ops.getSettings(db, oid)), undefined, {}, env);
      }
      if (url.pathname === '/api/store/incentive-events' && req.method === 'POST') {
        const key = `${clientIp(req, env)}|incentive-event`;
        const gate = limiter.check(key);
        if (!gate.allowed) return send(res, 429, { error: 'أحداث كثيرة' }, undefined, {}, env);
        const body = await json(req);
        const oid = (await ops.orgBySlug(db, body.restaurant_slug||null))?.id;
        if (!oid) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
        limiter.recordSuccess(key);
        return send(res, 201, await marketing.recordIncentiveEvent(db, oid, body), undefined, {}, env);
      }
      if (url.pathname === '/api/store/funnel-events' && req.method === 'POST') {
        const key = `${clientIp(req, env)}|store-funnel`;
        const gate = limiter.check(key);
        if (!gate.allowed) return send(res, 429, { error: 'أحداث كثيرة' }, undefined, {}, env);
        const body = await json(req);
        const oid = (await ops.orgBySlug(db, body.restaurant_slug||null))?.id;
        if (!oid) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
        limiter.recordSuccess(key);
        return send(res, 201, await storePlus.recordFunnelEvent(db, oid,
          { ...body, from_client:true }), undefined, {}, env);
      }
      const trackM = url.pathname.match(/^\/api\/store\/orders\/([A-Za-z0-9-]+)$/);
      if (trackM && req.method === 'GET')
        return send(res, 200, await ops.trackOrder(db, trackM[1], q.token), undefined, {}, env);
      if (url.pathname === '/api/store/slots' && req.method === 'GET') {
        const oid = (await ops.orgBySlug(db, q.restaurant||null))?.id;
        const settings = await ops.getSettings(db, oid);
        const slots = await growth.listSlots(db, oid, settings, q.date || mv.today());
        slots.suggestion = await growth.suggestBranch(db, oid, settings, q.slot || null);
        return send(res, 200, slots, undefined, {}, env);
      }
      if (url.pathname === '/api/store/coupon/validate' && req.method === 'POST') {
        const body = await json(req);
        const v = await growth.validateCoupon(db, (await ops.orgBySlug(db, body.restaurant_slug||null))?.id, body.code, Number(body.subtotal || 0), body.phone || null);
        return send(res, 200, { code: v.code, kind: v.kind, discount: v.discount, free_delivery: v.free_delivery }, undefined, {}, env);
      }
      if (url.pathname === '/api/store/feedback' && req.method === 'POST') {
        const body = await json(req);
        return send(res, 201, await growth.submitFeedback(db, (await ops.orgBySlug(db, body.restaurant_slug||null))?.id, body), undefined, {}, env);
      }
      if (url.pathname === '/api/store/profile' && req.method === 'POST') {
        const body = await json(req);
        return send(res, 200, await growth.customerProfile(db, (await ops.orgBySlug(db, body.restaurant_slug||null))?.id, body.phone, body.token), undefined, {}, env);
      }
      if (url.pathname === '/api/store/otp/status' && req.method === 'GET')
        return send(res, 200, growth.otpStatus(env), undefined, {}, env);
      if (url.pathname === '/api/store/otp/request' && req.method === 'POST') {
        const body = await json(req);
        return send(res, 200, await growth.requestOtp(db,
          (await ops.orgBySlug(db, body.restaurant_slug||null))?.id, body.phone, env), undefined, {}, env);
      }
      if (url.pathname === '/api/store/voice/synonym-proposal' && req.method === 'POST') {
        const body = await json(req);
        return send(res, 201, await growth.voiceSynonymProposal(db,
          (await ops.orgBySlug(db, body.restaurant_slug||null))?.id, body), undefined, {}, env);
      }
      if (url.pathname === '/api/store/orders/manage' && req.method === 'POST') {
        const body = await json(req);
        return send(res, 200, await growth.manageScheduledOrder(db,
          (await ops.orgBySlug(db, body.restaurant_slug||null))?.id, body), undefined, {}, env);
      }
      if (url.pathname === '/api/store/privacy' && req.method === 'POST') {
        const body = await json(req);
        return send(res, 200, await growth.customerPrivacy(db,
          (await ops.orgBySlug(db, body.restaurant_slug||null))?.id, body), undefined, {}, env);
      }
      if (url.pathname === '/api/store/reorder' && req.method === 'POST') {
        const key = `${clientIp(req, env)}|store-order`;
        const gate = limiter.check(key);
        if (!gate.allowed) return send(res, 429, { error: 'طلبات كثيرة؛ انتظر ثم حاول مجدداً' }, undefined, {}, env);
        const body = await json(req);
        const profile = await growth.customerProfile(db, (await ops.orgBySlug(db, body.restaurant_slug||null))?.id, body.phone, body.token);
        if (!profile.last_order?.items?.length) return send(res, 422, { error: 'لا طلب سابق لإعادته' }, undefined, {}, env);
        const r = await ops.createOrder(db, {
          branch_id: Number(body.branch_id || profile.last_order.branch_id),
          customer_name: body.customer_name || profile.name || 'عميل',
          customer_phone: body.phone, customer_address: body.customer_address || null,
          fulfillment: body.fulfillment || (body.customer_address ? 'delivery' : 'pickup'),
          delivery_zone: body.delivery_zone || null, scheduled_slot: body.scheduled_slot || null,
          coupon_code: body.coupon_code || null, channel: 'store',
          org_id: (await ops.orgBySlug(db, body.restaurant_slug||null))?.id || null,
          items: profile.last_order.items.map(i => ({ product_id: i.product_id, qty: i.qty })) });
        limiter.recordSuccess(key);
        return send(res, 201, r, undefined, {}, env);
      }


      /* ---- ideas15 public customer surfaces (no login) ---- */
      if (url.pathname.startsWith('/api/store/ideas/') && req.method === 'POST') {
        const key = `${clientIp(req, env)}|store-ideas`;
        const gate = limiter.check(key);
        if (!gate.allowed) return send(res, 429, { error: 'طلبات كثيرة؛ انتظر ثم حاول مجدداً' }, undefined, {}, env);
        const body = await json(req);
        const oid = (await ops.orgBySlug(db, body.restaurant_slug||null))?.id;
        if (!oid) return send(res, 404, { error: 'متجر غير موجود' }, undefined, {}, env);
        const seg = url.pathname.split('/')[4];
        const subM = url.pathname.match(/^\/api\/store\/ideas\/subscriptions\/(\d+)\/manage$/);
        let r;
        if (seg==='subscriptions' && subM) r = await ideas15.manageSubscription(db, oid, Number(subM[1]), body);
        else if (seg==='subscriptions') r = await ideas15.createSubscription(db, oid, body);
        else if (seg==='occasions') r = await ideas15.createOccasionBooking(db, oid, body);
        else if (seg==='gifts' && url.pathname.endsWith('/redeem')) r = await ideas15.redeemGift(db, oid, body);
        else if (seg==='gifts') r = await ideas15.createGift(db, oid, body);
        else if (seg==='taste' && url.pathname.endsWith('/delete')) r = await ideas15.deleteTaste(db, oid, body.phone);
        else if (seg==='taste' && url.pathname.endsWith('/get')) r = await ideas15.getTaste(db, oid, body.phone);
        else if (seg==='taste') r = await ideas15.saveTaste(db, oid, body);
        else if (seg==='item-rating') r = await ideas15.rateItem(db, oid, body);
        else if (seg==='delivery-quote') r = await ideas15.deliveryQuote(db, oid, body);
        else if (seg==='batching-accept') r = await ideas15.acceptBatching(db, oid, body);
        else return send(res,404,{error:'مسار أفكار غير موجود'},undefined,{},env);
        limiter.recordSuccess(key);
        return send(res, 201, r, undefined, {}, env);
      }

      /* ---- platform + modern public surfaces ---- */
      if (url.pathname === '/api/platform/plans' && req.method === 'GET')
        return send(res, 200, platform.publicPlans(), undefined, {}, env);
      if (url.pathname === '/api/customer/restaurants' && req.method === 'GET')
        return send(res, 200, await platform.publicRestaurants(db, { q:q.q||'' }), undefined, {}, env);
      if (url.pathname === '/api/customer/reviews' && req.method === 'GET') {
        const org = await ops.orgBySlug(db, q.restaurant||null);
        if (!org) return send(res, 404, { error:'مطعم غير موجود' }, undefined, {}, env);
        return send(res, 200, await modern.publicReviews(db, org.id), undefined, {}, env);
      }
      if (url.pathname === '/api/customer/profile/unified' && req.method === 'POST') {
        const body = await json(req);
        const org = await ops.orgBySlug(db, body.restaurant_slug||null);
        if (!org) return send(res, 404, { error:'مطعم غير موجود' }, undefined, {}, env);
        return send(res, 200, await modern.unifiedCustomer(db, org.id, body.phone, body.token), undefined, {}, env);
      }
      if (url.pathname === '/api/customer/consent' && req.method === 'POST') {
        const body = await json(req);
        const org = await ops.orgBySlug(db, body.restaurant_slug||null);
        if (!org) return send(res, 404, { error:'مطعم غير موجود' }, undefined, {}, env);
        return send(res, 200, await modern.updateCustomerConsent(db, org.id, body), undefined, {}, env);
      }
      if (url.pathname === '/api/customer/abandoned-cart' && req.method === 'POST') {
        const key = `${clientIp(req, env)}|abandoned-cart`;
        const gate = limiter.check(key);
        if (!gate.allowed) return send(res, 429, { error:'طلبات كثيرة؛ انتظر ثم حاول مجدداً' }, undefined, {}, env);
        const body = await json(req);
        const org = await ops.orgBySlug(db, body.restaurant_slug||null);
        if (!org) return send(res, 404, { error:'مطعم غير موجود' }, undefined, {}, env);
        const r = await modern.saveAbandonedCart(db, org.id, body);
        limiter.recordSuccess(key);
        return send(res, 201, r, undefined, {}, env);
      }
      if (url.pathname === '/api/store/payment' && req.method === 'POST') {
        const body = await json(req);
        const orderOrg = body.restaurant_slug ? await ops.orgBySlug(db, body.restaurant_slug) : null;
        const settings = await ops.getSettings(db, orderOrg?.id || (await ops.orgBySlug(db,null))?.id);
        return send(res, 200, await platform.createPayment(db, body, settings, env), undefined, {}, env);
      }
      if (url.pathname === '/api/payment/webhook' && req.method === 'POST')
        return send(res, 200, await platform.paymentWebhook(db, await json(req),
          req.headers['x-adra-payment-secret'], env), undefined, {}, env);
      if (url.pathname === '/api/phone/webhook' && req.method === 'POST')
        return send(res, 200, await modern.phoneWebhook(db, await json(req),
          req.headers['x-adra-phone-secret'], { env }), undefined, {}, env);
      if (url.pathname === '/api/agent/openapi.json' && req.method === 'GET')
        return send(res, 200, modern.agentOpenApi(), undefined, {}, env);
      if (url.pathname === '/api/agent/menu' && req.method === 'GET')
        return send(res, 200, await modern.agentMenu(db,
          req.headers['x-adra-api-key'] || requestToken(req), q.restaurant||null), undefined, {}, env);
      if (url.pathname === '/api/agent/orders' && req.method === 'POST') {
        const key = `${clientIp(req, env)}|agent-order`;
        const gate = limiter.check(key);
        if (!gate.allowed) return send(res, 429, { error:'طلبات وكلاء كثيرة؛ انتظر ثم حاول مجدداً' }, undefined, {}, env);
        const r = await modern.agentCreateOrder(db,
          req.headers['x-adra-api-key'] || requestToken(req), await json(req));
        limiter.recordSuccess(key);
        return send(res, 201, r, undefined, {}, env);
      }
      if (url.pathname === '/api/agent/orders' && req.method === 'GET') {
        await modern.authenticateApiKey(db, req.headers['x-adra-api-key'] || requestToken(req), 'orders:read');
        return send(res, 200, await ops.trackOrder(db, q.code, q.token), undefined, {}, env);
      }
      const intM = url.pathname.match(/^\/api\/integrations\/([a-z_]+)\/orders\/webhook$/);
      if (intM && req.method === 'POST') {
        const body = await json(req);
        return send(res, 201, await modern.integrationOrderWebhook(db, {
          provider:intM[1], org_slug:body.restaurant_slug || q.restaurant, payload:body,
          secret:req.headers['x-adra-integration-secret'] }, env), undefined, {}, env);
      }
      if (url.pathname === '/api/whatsapp/status' && req.method === 'GET')
        return send(res, 200, ops.whatsappStatus(env), undefined, {}, env);
      if (url.pathname === '/api/whatsapp/webhook' && req.method === 'GET') {
        const v = await ops.whatsappWebhookVerify(q, env);
        if (!v.ok) return send(res, v.reason==='not_configured'?501:403,
          { error: v.reason==='not_configured' ? 'واتساب الرسمي غير مفعّل بعد: يلزم ربط WhatsApp Business وضبط WHATSAPP_VERIFY_TOKEN' : 'رمز تحقق غير صحيح' }, undefined, {}, env);
        return send(res, 200, String(v.challenge), 'text/plain; charset=utf-8', {}, env);
      }
      if (url.pathname === '/api/whatsapp/webhook' && req.method === 'POST') {
        if (!env.WHATSAPP_VERIFY_TOKEN) return send(res, 501,
          { error: 'واتساب الرسمي غير مفعّل بعد؛ روابط wa.me تعمل دون ربط' }, undefined, {}, env);
        const waBody = await json(req);
        const waResult = await modern.whatsappWebhook(db, waBody, { env });
        waResult.marketing_optouts = await marketing.handleInboundOptouts(db, waBody).catch(()=>({recorded:0}));
        return send(res, 200, waResult, undefined, {}, env);
      }
      if (url.pathname === '/api/whatsapp/telnyx/webhook' && req.method === 'POST') {
        if (!env.TELNYX_PUBLIC_KEY) return send(res, 501,
          { error: 'Telnyx غير مهيأ بعد: يلزم TELNYX_PUBLIC_KEY للتحقق من التوقيع؛ روابط wa.me تعمل دون ربط' },
          undefined, {}, env);
        const rawBody = await readBody(req);
        const v = ops.telnyxVerifyWebhook(rawBody, req.headers, env);
        if (!v.ok) return send(res, 403,
          { error: 'توقيع Telnyx غير صالح', reason: v.reason }, undefined, {}, env);
        let telnyxBody;
        try { telnyxBody = JSON.parse(rawBody || '{}'); }
        catch (e) { return send(res, 400, { error: 'جسم Webhook ليس JSON صالحاً' }, undefined, {}, env); }
        const telnyxResult = await modern.telnyxWhatsappWebhook(db, telnyxBody, { env });
        const tp = telnyxBody?.data?.payload || {};
        if (telnyxBody?.data?.event_type === 'message.received' && !telnyxResult.duplicate)
          telnyxResult.marketing_optouts = await marketing.handleInboundOptouts(db,
            { entry: [{ changes: [{ value: { messages: [{
              from: tp.from?.phone_number || tp.from,
              text: { body: tp.body?.text?.body || tp.text || '' } }] } }] }] })
            .catch(() => ({ recorded: 0 }));
        return send(res, 200, telnyxResult, undefined, {}, env);
      }
      if (url.pathname.startsWith('/api/')) {
        const user = await authed(req); if (!user) return send(res, 401, { error: 'يلزم تسجيل الدخول' }, undefined, {}, env);
        // Courier isolation: own assigned orders only.
        if (user.role === 'courier' && !['/api/me','/api/logout','/api/orders','/api/scan','/api/courier/board','/api/smart/route','/api/notifications','/api/courier/status','/api/courier/location','/api/couriers/performance','/api/courier-app/today','/api/courier-app/shift/start','/api/courier-app/shift/end','/api/courier-app/action','/api/courier-app/push/config','/api/courier-app/push/subscribe','/api/courier-app/push/unsubscribe','/api/courier-app/push/test','/api/courier/batch','/api/courier/cash-settlement','/api/courier/eta','/api/courier/incentives','/api/courier/safety','/api/field/route','/api/field/config'].includes(url.pathname)
            && !/^\/api\/orders\/\d+\/(transition|fail-delivery|print)$/.test(url.pathname)
            && !/^\/api\/notifications\/\d+\/ack$/.test(url.pathname))
          return send(res, 403, { error: 'حساب المندوب يصل إلى طلباته المسندة فقط' }, undefined, {}, env);
        // Fine-grained roles: accountant is read-only; order receiver is orders-scoped.
        if (user.role === 'accountant_readonly' && req.method !== 'GET'
            && !['/api/logout','/api/chat'].includes(url.pathname))
          return send(res, 403, { error: 'المحاسب قراءة فقط' }, undefined, {}, env);
        if (user.role === 'order_receiver'
            && !['/api/me','/api/logout','/api/orders','/api/couriers','/api/alerts','/api/settings',
                 '/api/scan','/api/feedback','/api/stockout','/api/products','/api/smart/overview',
                 '/api/home','/api/pos/sales','/api/warehouse','/api/factory-orders',
                 '/api/smart/assignment','/api/smart/proposals','/api/smart/churn','/api/smart/route','/api/chat','/api/ai/status','/api/ai/summary','/api/ai/search','/api/notifications','/api/couriers/map','/api/couriers/performance','/api/modern/kds','/api/modern/kds/action','/api/modern/conversation/simulate','/api/modern/phone/simulate','/api/modern/conversations','/api/modern/attendance'].includes(url.pathname)
            && !/^\/api\/orders\/\d+\/(transition|assign|assignment-suggestion|fail-delivery|print)$/.test(url.pathname)
            && !/^\/api\/couriers\/\d+$/.test(url.pathname)
            && !/^\/api\/notifications\/\d+\/ack$/.test(url.pathname)
            && !/^\/api\/alerts\/\d+\/ack$/.test(url.pathname))
          return send(res, 403, { error: 'مستلم الطلبات يصل إلى الطلبات وما يتصل بها فقط' }, undefined, {}, env);
        if (user.role === 'order_receiver' && url.pathname === '/api/settings' && req.method !== 'GET')
          return send(res, 403, { error: 'الإعدادات للإدارة العليا' }, undefined, {}, env);
        if (user.role === 'lab_manager'
            && !['/api/me','/api/logout','/api/change-password','/api/products','/api/notifications','/api/lab/board','/api/lab/production','/api/lab/dispatch','/api/lab/labs','/api/factory-orders','/api/purchases/board','/api/purchases','/api/suppliers','/api/home','/api/lab/plan','/api/lab/batches','/api/lab/yield','/api/lab/qc','/api/lab/raw-draft','/api/lab/production-log','/api/field/lab','/api/field/config'].includes(url.pathname)
            && !/^\/api\/factory-orders\/\d+\/transition$/.test(url.pathname)
            && !/^\/api\/purchases\/\d+\/(ordered|receive|cancel)$/.test(url.pathname)
            && !/^\/api\/notifications\/\d+\/ack$/.test(url.pathname))
          return send(res, 403, { error: 'حساب المعمل يصل إلى معمله ومشترياته فقط' }, undefined, {}, env);
        if (user.role === 'purchasing_manager'
            && !['/api/me','/api/logout','/api/change-password','/api/products','/api/notifications','/api/purchases/board','/api/purchases','/api/suppliers','/api/purchases/material-stock/adjust','/api/modern/inventory','/api/home','/api/field/invoices','/api/field/config'].includes(url.pathname)
            && !/^\/api\/purchases\/\d+\/(ordered|receive|cancel)$/.test(url.pathname)
            && !/^\/api\/supplier-invoices\/\d+\/file$/.test(url.pathname)
            && !/^\/api\/notifications\/\d+\/ack$/.test(url.pathname))
          return send(res, 403, { error: 'حساب المشتريات يصل إلى المشتريات والمخزون فقط' }, undefined, {}, env);
        const date = q.date || mv.today();
        if (user.must_change_password && !['/api/me','/api/logout','/api/change-password'].includes(url.pathname))
          return send(res, 403, { error:'يجب تغيير كلمة المرور المؤقتة عند أول دخول قبل استخدام النظام', code:'MUST_CHANGE_PASSWORD' }, undefined, {}, env);
        if (url.pathname === '/api/me') return send(res, 200, { user }, undefined, {}, env);
        if (url.pathname === '/api/change-password' && req.method === 'POST') {
          const body = await json(req);
          const r = await changePassword(db, user, body.current_password, body.new_password, requestToken(req));
          await audit(db, { orgId:user.org_id, userId:user.id, action:'auth.password.change' });
          return send(res, 200, r, undefined, {}, env);
        }
        if (url.pathname === '/api/branch-logins' && req.method === 'GET') {
          if (user.role!=='owner') return send(res,403,{error:'ضبط كلمات مرور الفروع للمالك فقط'},undefined,{},env);
          const rows = await db.prepare('SELECT id,name_ar,city,slug FROM branches WHERE org_id=? ORDER BY id').all(user.org_id);
          const cfgRow = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='branch_settings_json'").get(user.org_id);
          let cfg={}; try{cfg=JSON.parse(cfgRow?.value||'{}');}catch(e){}
          const out=[];
          for (const b of rows) { const username=cfg[b.id]?.username||null;
            const acct=username?await db.prepare('SELECT id,must_change_password,active FROM users WHERE email=?').get(username+'@durat.local'):null;
            out.push({branch_id:b.id,name_ar:b.name_ar,city:b.city,slug:b.slug,district:cfg[b.id]?.district||null,
              lab_name:cfg[b.id]?.lab_name||null,username,coming_soon:cfg[b.id]?.coming_soon===true,
              has_account:!!acct, must_change_password:!!acct&&Number(acct.must_change_password)===1}); }
          return send(res,200,{branches:out,note:'اضبط كلمة مؤقتة لكل فرع بنفسك هنا؛ سيُجبر الفرع على تغييرها عند أول دخول. لا ترسل كلمات المرور في المحادثة.'},undefined,{},env);
        }
        if (url.pathname === '/api/branch-logins' && req.method === 'POST') {
          if (user.role!=='owner') return send(res,403,{error:'ضبط كلمات مرور الفروع للمالك فقط'},undefined,{},env);
          const body = await json(req);
          const branch = await db.prepare('SELECT * FROM branches WHERE id=? AND org_id=?').get(Number(body.branch_id),user.org_id);
          if (!branch) return send(res,404,{error:'فرع غير معروف'},undefined,{},env);
          if (String(body.password||'').length<12) return send(res,400,{error:'كلمة المرور المؤقتة 12 حرفاً فأكثر'},undefined,{},env);
          const cfgRow = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='branch_settings_json'").get(user.org_id);
          let cfg={}; try{cfg=JSON.parse(cfgRow?.value||'{}');}catch(e){}
          const username=cfg[branch.id]?.username;
          if (!username) return send(res,400,{error:'اسم مستخدم الفرع غير مضبوط بعد'},undefined,{},env);
          const email=username+'@durat.local';
          const existing=await db.prepare('SELECT id FROM users WHERE email=?').get(email);
          let uid;
          if (existing) { uid=existing.id;
            await db.prepare("UPDATE users SET password_hash=?,must_change_password=1,active=1,role='branch_manager',org_id=? WHERE id=?")
              .run(hashPassword(String(body.password)),user.org_id,uid);
          } else {
            uid=Number((await db.prepare("INSERT INTO users(org_id,email,name,role,password_hash,created_at,must_change_password) VALUES(?,?,?,'branch_manager',?,?,1)")
              .run(user.org_id,email,'مدير '+branch.name_ar,hashPassword(String(body.password)),now())).lastInsertRowid);
          }
          await db.prepare('DELETE FROM sessions WHERE user_id=?').run(uid);
          await db.prepare('DELETE FROM user_branches WHERE user_id=?').run(uid);
          await db.prepare('INSERT INTO user_branches(user_id,branch_id) VALUES(?,?)').run(uid,branch.id);
          await audit(db,{orgId:user.org_id,userId:user.id,action:'branch_login.set',entity:'branch:'+branch.id,details:{username}});
          return send(res,200,{ok:true,branch_id:branch.id,username,must_change_password:true},undefined,{},env);
        }
        if (url.pathname === '/api/logout' && req.method === 'POST') {
          const tokenHash = crypto.createHash('sha256').update(requestToken(req) || '').digest('hex');
          await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash);
          return send(res, 200, { ok: true }, undefined,
            { 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isProduction(env) ? '; Secure' : ''}` }, env);
        }
        if (url.pathname === '/api/chat' && req.method === 'POST') {
          const { message } = await json(req); if (!message) return send(res, 400, { error: 'رسالة فارغة' }, undefined, {}, env);
          // AI layer: LLM + monitored tools when key/model configured in env,
          // honest deterministic fallback (labelled) otherwise.
          return send(res, 200, await ai.chatAI(db, user, message, { env }), undefined, {}, env);
        }
        if (url.pathname === '/api/ai/status' && req.method === 'GET')
          return send(res, 200, await ai.aiStatus(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/ai/preset/groq' && req.method === 'POST')
          return send(res, 200, await ai.applyGroqFreePreset(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/ai/test' && req.method === 'POST')
          return send(res, 200, await ai.testConnection(db, user, { env }), undefined, {}, env);
        /* ---- restaurant onboarding wizard (owner only) ---- */
        if (url.pathname === '/api/restaurants' && req.method === 'GET')
          return send(res, 200, { rows: await restaurant.listRestaurants(db, user),
            example_brief: user.role==='owner' ? restaurant.EXAMPLE_BRIEF : null }, undefined, {}, env);
        if (url.pathname === '/api/restaurants/analyze' && req.method === 'POST') {
          const body = await json(req);
          return send(res, 201, await restaurant.analyzeBrief(db, user, body.brief, { env }), undefined, {}, env);
        }
        if (url.pathname === '/api/restaurants/drafts' && req.method === 'GET')
          return send(res, 200, { rows: await restaurant.listDrafts(db, user) }, undefined, {}, env);
        const draftM = url.pathname.match(/^\/api\/restaurants\/drafts\/(\d+)(?:\/(approve))?$/);
        if (draftM && draftM[2]==='approve' && req.method === 'POST') {
          const body = await json(req).catch(()=>({}));
          return send(res, 201, await restaurant.approveDraft(db, user, Number(draftM[1]), body.draft||null), undefined, {}, env);
        }
        if (draftM && req.method === 'GET')
          return send(res, 200, await restaurant.getDraft(db, user, Number(draftM[1])), undefined, {}, env);
        if (draftM && req.method === 'PUT') {
          const body = await json(req);
          return send(res, 200, await restaurant.updateDraft(db, user, Number(draftM[1]), body.draft||body), undefined, {}, env);
        }
        if (url.pathname === '/api/restaurants/switch' && req.method === 'POST') {
          const body = await json(req);
          return send(res, 200, await restaurant.switchRestaurant(db, user, body.org_id), undefined, {}, env);
        }
        if (url.pathname === '/api/ai/summary' && req.method === 'GET')
          return send(res, 200, await ai.dailySummary(db, user), undefined, {}, env);
        if (url.pathname === '/api/ai/search' && req.method === 'GET')
          return send(res, 200, await ai.searchRecords(db, user, q.q || ''), undefined, {}, env);
        // Sahl/POS sales import is DISABLED by owner decision: ADRA is independent,
        // quantity movement only. Legacy importer code stays dormant, unreachable.
        if (url.pathname === '/api/import/sales')
          return send(res, 410, { error: 'استيراد مبيعات الكاشير معطّل بقرار الإدارة: أدرى نظام حركة كميات مستقل في هذه المرحلة' }, undefined, {}, env);
        /* products */
        if (url.pathname === '/api/products' && req.method === 'GET')
          return send(res, 200, { rows: await mv.listProducts(db, user, { includeInactive: q.all === '1' }) }, undefined, {}, env);
        if (url.pathname === '/api/products' && req.method === 'POST')
          return send(res, 201, await mv.createProduct(db, user, await json(req)), undefined, {}, env);
        const prod = url.pathname.match(/^\/api\/products\/(\d+)$/);
        if (prod && req.method === 'PUT') return send(res, 200, await mv.updateProduct(db, user, Number(prod[1]), await json(req)), undefined, {}, env);
        /* branch day */
        const dayM = url.pathname.match(/^\/api\/branches\/(\d+)\/day(?:\/(receiving|fill-receiving|ready|closing|approve|correct|attachment|financials|expenses|notify-owner|readiness|start-suggestions|prep-tomorrow))?$/);
        if (dayM) {
          const branchId = Number(dayM[1]); const action = dayM[2];
          if (!action && req.method === 'GET') return send(res, 200, await mv.dayView(db, user, branchId, date), undefined, {}, env);
          if (action === 'readiness' && req.method === 'GET')
            return send(res, 200, await mv.branchReadiness(db, user, branchId, date), undefined, {}, env);
          if (action === 'start-suggestions' && req.method === 'GET')
            return send(res, 200, await mv.startSuggestions(db, user, branchId, date), undefined, {}, env);
          if (action === 'financials' && req.method === 'GET')
            return send(res, 200, await opsPlus.getClosingFinancials(db, user, branchId, date), undefined, {}, env);
          const body = await json(req); const d = body.date || date;
          if (action === 'receiving') return send(res, 200, await mv.saveReceiving(db, user, branchId, d, body.lines || []), undefined, {}, env);
          if (action === 'fill-receiving') return send(res, 200, await mv.fillReceiving(db, user, branchId, d, body.source), undefined, {}, env);
          if (action === 'ready') return send(res, 200, await mv.markReady(db, user, branchId, d), undefined, {}, env);
          if (action === 'closing') return send(res, 200, await mv.saveClosingDraft(db, user, branchId, d, body.lines || [], body.note ?? null), undefined, {}, env);
          if (action === 'financials') return send(res, 200, await opsPlus.saveClosingFinancials(db, user, branchId, d, body), undefined, {}, env);
          if (action === 'expenses') return send(res, 201, await opsPlus.addDayExpense(db, user, branchId, d, body), undefined, {}, env);
          if (action === 'notify-owner') return send(res, 200, await opsPlus.notifyOwnerClosing(db, user, branchId, d, env, {force:Boolean(body.force)}), undefined, {}, env);
          if (action === 'approve') return send(res, 200, await opsPlus.approveClosing(db, user, branchId, d, body, env), undefined, {}, env);
          if (action === 'correct') return send(res, 200, await mv.correctClosed(db, user, branchId, d, body), undefined, {}, env);
          if (action === 'attachment') return send(res, 201, await mv.saveAttachment(db, user, branchId, d, body), undefined, {}, env);
          if (action === 'prep-tomorrow') {
            const target = body.target_date || ops.addDays(d, 1);
            const prep = await smart.generatePrepOrder(db, user, { target_date: target });
            return send(res, 200, { ...prep, note: 'مسودة تجهيز غد من إغلاقات فعلية؛ الاعتماد للمالك من لوحته ولا تنفيذ قبل اعتماده' }, undefined, {}, env);
          }
        }
        /* attachment bytes from DB (BLOB/BYTEA), branch-scoped */
        const attM = url.pathname.match(/^\/api\/attachments\/(\d+)$/);
        if (attM && req.method === 'GET') {
          const att = await mv.getAttachment(db, user, Number(attM[1]));
          if (!att) return send(res, 404, { error: 'مرفق غير موجود' }, undefined, {}, env);
          return send(res, 200, att.data, att.mime,
            { 'Content-Disposition': `inline; filename="${att.filename.replace(/[^\w.\-]/g, '_')}"`,
              'Cache-Control': 'private, no-store' }, env);
        }
        const expM = url.pathname.match(/^\/api\/branches\/(\d+)\/day\/expenses\/(\d+)$/);
        if (expM && req.method === 'DELETE')
          return send(res, 200, await opsPlus.deleteDayExpense(db, user, Number(expM[1]), date, Number(expM[2])), undefined, {}, env);
        const expReceiptM = url.pathname.match(/^\/api\/day-expenses\/(\d+)\/receipt$/);
        if (expReceiptM && req.method === 'GET') {
          const r = await opsPlus.getExpenseReceipt(db, user, Number(expReceiptM[1]));
          if (!r) return send(res, 404, { error: 'إيصال غير موجود' }, undefined, {}, env);
          return send(res, 200, r.data, r.mime, { 'Content-Disposition': `inline; filename="${r.filename.replace(/[^\w.\-]/g,'_')}"`, 'Cache-Control':'private, no-store' }, env);
        }
        /* transfers */
        if (url.pathname === '/api/transfers' && req.method === 'GET')
          return send(res, 200, { rows: await mv.listTransfers(db, user, { date: q.date || null }) }, undefined, {}, env);
        if (url.pathname === '/api/transfers' && req.method === 'POST')
          return send(res, 201, await mv.createTransfer(db, user, await json(req)), undefined, {}, env);
        const tr = url.pathname.match(/^\/api\/transfers\/(\d+)\/confirm$/);
        if (tr && req.method === 'POST') return send(res, 200, await mv.confirmTransfer(db, user, Number(tr[1]), await json(req)), undefined, {}, env);
        /* dashboard / history / export */
        if (url.pathname === '/api/dashboard')
          return send(res, 200, await mv.dashboard(db, user, { from: q.from || date, to: q.to || date,
            branchId: q.branch_id ? Number(q.branch_id) : null, productId: q.product_id ? Number(q.product_id) : null }), undefined, {}, env);
        if (url.pathname === '/api/history')
          return send(res, 200, { rows: await mv.historyRows(db, user, { from: q.from || null, to: q.to || null,
            branchId: q.branch_id ? Number(q.branch_id) : null, productId: q.product_id ? Number(q.product_id) : null }) }, undefined, {}, env);
        if (url.pathname === '/api/export') {
          const rows = await mv.historyRows(db, user, { from: q.from || null, to: q.to || null,
            branchId: q.branch_id ? Number(q.branch_id) : null, productId: q.product_id ? Number(q.product_id) : null });
          await audit(db, { orgId: user.org_id, userId: user.id, action: 'report.export', details: { format: q.format, rows: rows.length } });
          if (q.format === 'xlsx') return send(res, 200, toXlsx(rows),
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            { 'Content-Disposition': 'attachment; filename="adra-movement.xlsx"' }, env);
          return send(res, 200, toCsv(rows), 'text/csv; charset=utf-8',
            { 'Content-Disposition': 'attachment; filename="adra-movement.csv"' }, env);
        }
        if (url.pathname === '/api/forecast') {
          const branchId = Number(q.branch_id || user.branches[0]?.id);
          return send(res, 200, await mv.forecastTomorrow(db, user, branchId), undefined, {}, env);
        }

        /* ---- ops expansion: alerts / forecast / today / orders / couriers ---- */
        if (url.pathname === '/api/settings' && req.method === 'GET')
          return send(res, 200, await ops.getSettings(db, user.org_id), undefined, {}, env);
        if (url.pathname === '/api/settings' && req.method === 'PUT')
          return send(res, 200, await ops.setSettings(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/alerts' && req.method === 'GET')
          return send(res, 200, { rows: await ops.listAlerts(db, user, { status: q.status || null }) }, undefined, {}, env);
        const ackM = url.pathname.match(/^\/api\/alerts\/(\d+)\/ack$/);
        if (ackM && req.method === 'POST') return send(res, 200, await ops.ackAlert(db, user, Number(ackM[1])), undefined, {}, env);
        if (url.pathname === '/api/today-now')
          return send(res, 200, await ops.todayNow(db, user), undefined, {}, env);
        if (url.pathname === '/api/weekly')
          return send(res, 200, await ops.weeklyComparison(db, user), undefined, {}, env);
        if (url.pathname === '/api/forecast-v2') {
          const branchId = Number(q.branch_id || user.branches[0]?.id);
          return send(res, 200, await ops.forecastV2(db, user, branchId), undefined, {}, env);
        }
        if (url.pathname === '/api/forecast-decision' && req.method === 'POST')
          return send(res, 200, await ops.saveForecastDecision(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/couriers' && req.method === 'GET')
          return send(res, 200, { rows: await ops.listCouriers(db, user) }, undefined, {}, env);
        if (url.pathname === '/api/couriers' && req.method === 'POST')
          return send(res, 201, await ops.createCourier(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/couriers/map' && req.method === 'GET')
          return send(res, 200, await delivery.courierMap(db, user, await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (url.pathname === '/api/couriers/performance' && req.method === 'GET')
          return send(res, 200, await delivery.courierPerformance(db, user, { date:q.date||mv.today() }), undefined, {}, env);
        const courierM = url.pathname.match(/^\/api\/couriers\/(\d+)$/);
        if (courierM && req.method === 'PUT')
          return send(res, 200, await delivery.updateCourier(db, user, Number(courierM[1]), await json(req)), undefined, {}, env);
        if (url.pathname === '/api/courier/status' && req.method === 'POST') {
          const body=await json(req);
          return send(res, 200, await delivery.setOwnCourierStatus(db, user, body.status), undefined, {}, env);
        }
        if (url.pathname === '/api/courier/location' && req.method === 'POST')
          return send(res, 200, await delivery.updateCourierLocation(db, user, await json(req)), undefined, {}, env);
        /* ---- separate courier web app (/courier), same orders/database ---- */
        if (url.pathname === '/api/courier-app/today' && req.method === 'GET')
          return send(res, 200, await courierApp.today(db, user, await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (url.pathname === '/api/courier-app/shift/start' && req.method === 'POST')
          return send(res, 200, await courierApp.startShift(db, user), undefined, {}, env);
        if (url.pathname === '/api/courier-app/shift/end' && req.method === 'POST')
          return send(res, 200, await courierApp.endShift(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/courier-app/action' && req.method === 'POST')
          return send(res, 200, await courierApp.action(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/courier-app/push/config' && req.method === 'GET') {
          if (user.role!=='courier') return send(res,403,{error:'إشعارات المندوب لحساب مندوب فقط'},undefined,{},env);
          return send(res, 200, await push.pushConfig(db, user, env), undefined, {}, env);
        }
        if (url.pathname === '/api/courier-app/push/subscribe' && req.method === 'POST')
          return send(res, 200, await push.subscribe(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/courier-app/push/unsubscribe' && req.method === 'POST') {
          const body=await json(req);
          return send(res, 200, await push.unsubscribe(db, user, body.endpoint), undefined, {}, env);
        }
        if (url.pathname === '/api/courier-app/push/test' && req.method === 'POST') {
          if (user.role!=='courier') return send(res,403,{error:'اختبار إشعارات المندوب لحساب مندوب فقط'},undefined,{},env);
          await delivery.notify(db,{orgId:user.org_id,userId:user.id,kind:'push_test',
            title:'إشعارات مناديب درة العنب تعمل',body:'هذا إشعار تجريبي من تطبيق المندوب',
            dedupe:`push_test:${user.id}:${Date.now()}`});
          return send(res,200,{ok:true,note:'أُنشئ إشعار داخلي وأُرسل Push للأجهزة المشتركة إن وجدت'},undefined,{},env);
        }
        if (url.pathname === '/api/notifications' && req.method === 'GET') {
          const settings=await ops.getSettings(db,user.org_id);
          await delivery.checkLateOrders(db,user,{lateMinutes:Number(settings.order_late_minutes||60)});
          await ops.checkAlerts(db,user).catch(()=>[]);
          return send(res, 200, await delivery.listNotifications(db,user,{status:q.status===undefined?'open':(q.status||null)}), undefined, {}, env);
        }
        const notifM = url.pathname.match(/^\/api\/notifications\/(\d+)\/ack$/);
        if (notifM && req.method === 'POST')
          return send(res, 200, await delivery.ackNotification(db,user,Number(notifM[1])), undefined, {}, env);
        if (url.pathname === '/api/ai/authority' && req.method === 'GET')
          return send(res, 200, await authority.authorityState(db,user), undefined, {}, env);
        if (url.pathname === '/api/ai/authority' && req.method === 'PUT')
          return send(res, 200, await authority.setAuthority(db,user,await json(req)), undefined, {}, env);
        if (url.pathname === '/api/ai/authority/emergency-stop' && req.method === 'POST') {
          const body=await json(req);
          return send(res, 200, await authority.emergencyStop(db,user,body.stop!==false), undefined, {}, env);
        }
        if (url.pathname === '/api/ai/actions' && req.method === 'POST')
          return send(res, 200, await authority.executeAiAction(db,user,await json(req)), undefined, {}, env);
        if (url.pathname === '/api/ai/executions' && req.method === 'GET')
          return send(res, 200, {rows:await authority.listExecutions(db,user)}, undefined, {}, env);
        const aiRbM = url.pathname.match(/^\/api\/ai\/executions\/(\d+)\/rollback$/);
        if (aiRbM && req.method === 'POST')
          return send(res, 200, await authority.rollbackExecution(db,user,Number(aiRbM[1])), undefined, {}, env);
        if (url.pathname === '/api/courier-profiles' && req.method === 'GET')
          return send(res, 200, await delivery.profileRows(db,user), undefined, {}, env);
        if (url.pathname === '/api/courier-profiles' && req.method === 'POST')
          return send(res, 201, await delivery.createCourierProfile(db,user,await json(req)), undefined, {}, env);
        if (url.pathname === '/api/couriers/readiness' && req.method === 'GET')
          return send(res, 200, await delivery.courierReadiness(db,user), undefined, {}, env);
        const profM = url.pathname.match(/^\/api\/courier-profiles\/(\d+)$/);
        if (profM && req.method === 'PUT')
          return send(res, 200, await delivery.updateCourierProfile(db,user,Number(profM[1]),await json(req)), undefined, {}, env);
        if (profM && req.method === 'DELETE')
          return send(res, 200, await delivery.deleteCourierProfile(db,user,Number(profM[1])), undefined, {}, env);
        const assignM = url.pathname.match(/^\/api\/orders\/(\d+)\/(assign|assignment-suggestion|fail-delivery|print)$/);
        if (assignM && assignM[2]==='assignment-suggestion' && req.method==='GET')
          return send(res, 200, await delivery.assignmentSuggestion(db,user,Number(assignM[1])), undefined, {}, env);
        if (assignM && assignM[2]==='assign' && req.method==='POST') {
          const body=await json(req);
          const assigned=await delivery.assignCourier(db,user,Number(assignM[1]),body.courier_profile_id?{courier_profile_id:body.courier_profile_id}:body.courier_id,{note:body.note||null});
          if(!assigned.duplicate&&ops.whatsappStatus(env).official_api_configured&&assigned.courier_phone)
            assigned.courier_whatsapp_official=await ops.whatsappSend(db,{orgId:user.org_id,
              phone:assigned.courier_phone,text:`طلب درة العنب ${assigned.order_code} أُسند إليك في تطبيق المناديب`},env)
              .catch(e=>({sent:false,error:e.message}));
          else if(!assigned.duplicate) assigned.courier_whatsapp_official={sent:false,
            reason:'whatsapp_not_configured',manual_link:assigned.courier_whatsapp_link||null,
            note:'واتساب الرسمي غير مفعّل؛ استخدم الرابط اليدوي أو إشعار تطبيق المندوب'};
          return send(res, 200, assigned, undefined, {}, env);
        }
        if (assignM && assignM[2]==='fail-delivery' && req.method==='POST') {
          const body=await json(req);
          return send(res, 200, await delivery.failDelivery(db,user,Number(assignM[1]),body.reason), undefined, {}, env);
        }
        if (assignM && assignM[2]==='print' && req.method==='GET') {
          const printed=await delivery.printOrder(db,user,Number(assignM[1]));
          return send(res, 200, printed.html, 'text/html; charset=utf-8', {}, env);
        }
        if (url.pathname === '/api/orders' && req.method === 'GET')
          return send(res, 200, { rows: await ops.listOrders(db, user, { status:q.status||null,branch_id:q.branch_id?Number(q.branch_id):null,q:q.q||null,date:q.date||null,channel:q.channel||null,fulfillment:q.fulfillment||null,courier_id:q.courier_id?Number(q.courier_id):null,slot:q.slot||null }) }, undefined, {}, env);
        if (url.pathname === '/api/orders' && req.method === 'POST') {
          if (['courier','accountant_readonly'].includes(user.role)) return send(res, 403, { error: 'إنشاء الطلبات للإدارة ومشرفي الفروع ومستلمي الطلبات والمتجر' }, undefined, {}, env);
          const body = await json(req);
          await mv.dayView(db, user, Number(body.branch_id), mv.today()).catch(e=>{ if(e.code==='FORBIDDEN') throw e; });
          return send(res, 201, await ops.createOrder(db, { ...body, channel: body.channel==='whatsapp'?'whatsapp':'admin', created_by: user.id, org_id: user.org_id }), undefined, {}, env);
        }
        const ordM = url.pathname.match(/^\/api\/orders\/(\d+)\/transition$/);
        if (ordM && req.method === 'POST') {
          const tBody = await json(req);
          const updated = await ops.transitionOrder(db, user, Number(ordM[1]), tBody);
          if (['confirmed','preparing','ready'].includes(tBody.status))
            await x20System.deductBoxComponents(db, Number(ordM[1])).catch(()=>{});
          if (['preparing','ready','delivered'].includes(updated.status))
            updated.inventory_deduction = await modern.deductForOrder(db, updated.id, user.id)
              .catch(e => ({ deducted:false, error:e.message }));
          return send(res, 200, updated, undefined, {}, env);
        }
        if (url.pathname === '/api/scan' && req.method === 'POST')
          return send(res, 200, await ops.scanLookup(db, user, (await json(req)).code), undefined, {}, env);
        if (url.pathname === '/api/report/day') {
          const branchId = Number(q.branch_id || user.branches[0]?.id);
          const report = await ops.dayReport(db, user, branchId, q.date || date);
          const closing = await opsPlus.getClosingFinancials(db, user, branchId, q.date || date).catch(()=>null);
          if (closing) { report.text = closing.report_text; report.financials = closing.financials;
            report.expenses = closing.expenses; report.recorded_sales = closing.recorded_sales;
            report.variance = closing.variance; report.net = closing.net;
            report.whatsapp_link = closing.owner_whatsapp_link || report.whatsapp_link; }
          if (q.format === 'html') return send(res, 200, report.html, 'text/html; charset=utf-8', {}, env);
          if (q.format === 'svg') return send(res, 200, report.svg, 'image/svg+xml',
            { 'Content-Disposition': 'attachment; filename="adra-day-report.svg"' }, env);
          return send(res, 200, report, undefined, {}, env);
        }
        if (url.pathname === '/api/whatsapp/send' && req.method === 'POST') {
          if (user.role === 'courier') return send(res, 403, { error: 'إرسال واتساب للإدارة ومديري الفروع' }, undefined, {}, env);
          const body = await json(req);
          return send(res, 200, await ops.whatsappSend(db, { orgId: user.org_id, phone: body.phone, text: body.text }, env), undefined, {}, env);
        }
        /* ---- growth: coupons/feedback/stockout/courier board/staff/export/whatsapp setup ---- */
        if (url.pathname === '/api/coupons' && req.method === 'GET')
          return send(res, 200, { rows: await growth.listCoupons(db, user) }, undefined, {}, env);
        if (url.pathname === '/api/coupons' && req.method === 'POST')
          return send(res, 201, await growth.createCoupon(db, user, await json(req)), undefined, {}, env);
        const coupM = url.pathname.match(/^\/api\/coupons\/(\d+)$/);
        if (coupM && req.method === 'PUT')
          return send(res, 200, await growth.updateCoupon(db, user, Number(coupM[1]), await json(req)), undefined, {}, env);
        if (url.pathname === '/api/feedback' && req.method === 'GET')
          return send(res, 200, await growth.listFeedback(db, user), undefined, {}, env);
        if (url.pathname === '/api/stockout' && req.method === 'GET')
          return send(res, 200, await growth.stockoutForecast(db, user, await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (url.pathname === '/api/courier/board' && req.method === 'GET')
          return send(res, 200, await growth.courierBoard(db, user), undefined, {}, env);
        if (url.pathname === '/api/staff' && req.method === 'GET')
          return send(res, 200, { rows: await growth.listStaff(db, user) }, undefined, {}, env);
        if (url.pathname === '/api/staff' && req.method === 'POST')
          return send(res, 201, await growth.createStaff(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/whatsapp/setup' && req.method === 'GET') {
          if (user.role !== 'owner') return send(res, 403, { error: 'إعداد واتساب الرسمي للإدارة العليا' }, undefined, {}, env);
          return send(res, 200, growth.whatsappSetup(env, await ops.getSettings(db, user.org_id)), undefined, {}, env);
        }
        if (url.pathname === '/api/export/weekly/status' && req.method === 'GET') {
          const last = await db.prepare('SELECT * FROM export_runs WHERE org_id=? ORDER BY id DESC LIMIT 1').get(user.org_id);
          return send(res, 200, growth.exportStatus(await ops.getSettings(db, user.org_id), last || null), undefined, {}, env);
        }
        if ((url.pathname === '/api/export/weekly' && req.method === 'GET')
            || (url.pathname === '/api/export/weekly/run' && req.method === 'POST')) {
          const body = req.method === 'POST' ? await json(req) : {};
          const format = body.format || q.format || 'csv';
          const data = await growth.weeklyExportRows(db, user, { from: body.from || q.from || null, to: body.to || q.to || null });
          const headers = ['النوع','التاريخ/الوقت','الفرع','المنتج/رقم الطلب','الحالة','المتاح/الأصناف','المباع/الخصم','الهدر/رسوم التوصيل','المتبقي/الإجمالي','ملاحظة'];
          const rows = [
            ...data.movement.map(r => ['حركة كميات', r.date, r.branch, r.product, r.status_ar, r.available, r.sold, r.waste_total, r.remaining, r.note || '']),
            ...data.orders.map(o => ['طلب', o.created_at, o.branch, o.code, o.status, o.subtotal_sar, o.discount_sar, o.delivery_fee, o.total_sar,
              [o.fulfillment, o.scheduled_slot, o.coupon_code].filter(Boolean).join(' · ')]),
          ];
          await db.prepare('INSERT INTO export_runs(org_id,format,period_from,period_to,rows_count,created_by,created_at) VALUES(?,?,?,?,?,?,?)')
            .run(user.org_id, format, data.from, data.to, rows.length, user.id, now());
          await audit(db, { orgId: user.org_id, userId: user.id, action: 'export.weekly', details: { format, from: data.from, to: data.to, rows: rows.length } });
          if (format === 'xlsx') return send(res, 200, toXlsxRows(headers, rows),
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            { 'Content-Disposition': `attachment; filename="adra-weekly-${data.from}-${data.to}.xlsx"` }, env);
          return send(res, 200, toCsvRows(headers, rows), 'text/csv; charset=utf-8',
            { 'Content-Disposition': `attachment; filename="adra-weekly-${data.from}-${data.to}.csv"` }, env);
        }


        /* ---- platform batch: readiness/subscriptions/templates/import/payment/WhatsApp/owner/reports/jobs ---- */
        if (url.pathname === '/api/platform/readiness' && req.method === 'GET')
          return send(res, 200, await platform.readiness(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/platform/readiness/trial-day' && req.method === 'POST')
          return send(res, 200, await platform.markTrialDay(db, user), undefined, {}, env);
        if (url.pathname === '/api/platform/owner' && req.method === 'GET')
          return send(res, 200, await platform.ownerDashboard(db, user), undefined, {}, env);
        if (url.pathname === '/api/platform/subscription' && req.method === 'POST')
          return send(res, 200, await platform.updateSubscription(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/platform/invoice' && req.method === 'POST')
          return send(res, 201, await platform.createInvoice(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/platform/templates' && req.method === 'GET')
          return send(res, 200, platform.activityTemplates(), undefined, {}, env);
        if (url.pathname === '/api/platform/templates/draft' && req.method === 'POST')
          return send(res, 201, await platform.createTemplateDraft(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/platform/menu-import' && req.method === 'POST')
          return send(res, 201, await platform.importMenu(db, user, await json(req), { env }), undefined, {}, env);
        if (url.pathname === '/api/platform/menu-import/apply' && req.method === 'POST')
          return send(res, 200, await platform.applyMenuImport(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/platform/payment/status' && req.method === 'GET') {
          if (user.role !== 'owner') return send(res, 403, { error:'الدفع الإلكتروني للإدارة العليا' }, undefined, {}, env);
          return send(res, 200, platform.paymentStatus(await ops.getSettings(db,user.org_id), env), undefined, {}, env);
        }
        if (url.pathname === '/api/platform/whatsapp/templates' && req.method === 'GET')
          return send(res, 200, await platform.whatsappTemplates(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/platform/whatsapp/templates' && req.method === 'POST')
          return send(res, 200, await platform.upsertWhatsappTemplate(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/platform/whatsapp/send-template' && req.method === 'POST')
          return send(res, 200, await platform.sendWhatsappTemplate(db, user, await json(req), env), undefined, {}, env);
        if (url.pathname === '/api/platform/owner-report' && req.method === 'POST')
          return send(res, 200, await platform.morningReport(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/platform/owner-reports' && req.method === 'GET')
          return send(res, 200, await platform.listOwnerReports(db, user), undefined, {}, env);
        if (url.pathname === '/api/platform/health' && req.method === 'GET') {
          if (user.role !== 'owner') return send(res, 403, { error:'مراقبة المنصة للإدارة العليا' }, undefined, {}, env);
          return send(res, 200, await platform.healthCheck(db, { orgSlug:user.org_slug, measureCatalog:true }), undefined, {}, env);
        }
        if (url.pathname === '/api/platform/monitor' && req.method === 'POST')
          return send(res, 200, await platform.monitorRun(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/platform/backup' && req.method === 'POST')
          return send(res, 200, await platform.backupRun(db, user), undefined, {}, env);
        if (url.pathname === '/api/platform/restore/verify' && req.method === 'POST') {
          if (user.role !== 'owner') return send(res, 403, { error:'الاستعادة للإدارة العليا' }, undefined, {}, env);
          const body = await json(req);
          return send(res, 200, platform.verifySnapshot(body.snapshot || body), undefined, {}, env);
        }
        if (url.pathname === '/api/platform/restore' && req.method === 'POST')
          return send(res, 200, await platform.restoreSnapshot(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/platform/export/run' && req.method === 'POST')
          return send(res, 200, await platform.scheduledExportRun(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/platform/jobs' && req.method === 'GET')
          return send(res, 200, await platform.listJobs(db, user), undefined, {}, env);
        if (url.pathname === '/api/platform/jobs/run-due' && req.method === 'POST')
          return send(res, 200, await platform.runDueJobs(db, user, env), undefined, {}, env);
        const jobDlM = url.pathname.match(/^\/api\/platform\/jobs\/(\d+)\/download$/);
        if (jobDlM && req.method === 'GET') {
          const dl = await platform.jobDownload(db, user, Number(jobDlM[1]));
          return send(res, 200, dl.body, dl.type,
            { 'Content-Disposition': `attachment; filename="${dl.filename}"` }, env);
        }
        /* ---- modern-domain batch ---- */
        if (url.pathname === '/api/modern/conversation/simulate' && req.method === 'POST') {
          const body = await json(req);
          return send(res, 200, await modern.conversationTurn(db,
            { ...body, restaurant_slug:body.restaurant_slug || user.org_slug, channel:'whatsapp', simulate:true }, { env }), undefined, {}, env);
        }
        if (url.pathname === '/api/modern/conversations' && req.method === 'GET')
          return send(res, 200, await modern.conversationSessions(db, user), undefined, {}, env);
        if (url.pathname === '/api/modern/phone/status' && req.method === 'GET')
          return send(res, 200, modern.phoneAgentStatus(await ops.getSettings(db,user.org_id), env), undefined, {}, env);
        if (url.pathname === '/api/modern/phone/simulate' && req.method === 'POST')
          return send(res, 200, await modern.phoneSimulate(db, user, await json(req), { env }), undefined, {}, env);
        if (url.pathname === '/api/modern/kds' && req.method === 'GET')
          return send(res, 200, await modern.kdsBoard(db, user), undefined, {}, env);
        if (url.pathname === '/api/modern/kds/action' && req.method === 'POST')
          return send(res, 200, await modern.kdsAction(db, user, await json(req), { env }), undefined, {}, env);
        if (url.pathname === '/api/modern/inventory' && req.method === 'GET')
          return send(res, 200, await modern.inventoryBoard(db, user), undefined, {}, env);
        if (url.pathname === '/api/modern/ingredients' && req.method === 'POST')
          return send(res, 201, await modern.upsertIngredient(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/recipe' && req.method === 'POST')
          return send(res, 200, await modern.setRecipe(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/stock/adjust' && req.method === 'POST')
          return send(res, 200, await modern.adjustStock(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/purchase/propose' && req.method === 'POST')
          return send(res, 201, await modern.proposePurchase(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/purchase/decide' && req.method === 'POST')
          return send(res, 200, await modern.decidePurchase(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/supplier-invoice' && req.method === 'POST')
          return send(res, 201, await modern.importSupplierInvoice(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/supplier-invoice/apply' && req.method === 'POST')
          return send(res, 200, await modern.applySupplierInvoice(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/labor/forecast' && req.method === 'GET')
          return send(res, 200, await modern.laborForecast(db, user,
            { branch_id:Number(q.branch_id || user.branches[0]?.id), date:q.date || mv.today() }), undefined, {}, env);
        if (url.pathname === '/api/modern/labor/draft' && req.method === 'POST')
          return send(res, 201, await modern.generateLaborDraft(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/labor' && req.method === 'GET')
          return send(res, 200, await modern.laborBoard(db, user,
            { branch_id:q.branch_id?Number(q.branch_id):null, date:q.date || mv.today() }), undefined, {}, env);
        if (url.pathname === '/api/modern/labor/decide' && req.method === 'POST')
          return send(res, 200, await modern.decideLaborShift(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/attendance' && req.method === 'POST')
          return send(res, 201, await modern.attendanceClock(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/api-keys' && req.method === 'GET')
          return send(res, 200, await modern.listApiKeys(db, user), undefined, {}, env);
        if (url.pathname === '/api/modern/api-keys' && req.method === 'POST')
          return send(res, 201, await modern.createApiKey(db, user, await json(req)), undefined, {}, env);
        const keyM = url.pathname.match(/^\/api\/modern\/api-keys\/(\d+)$/);
        if (keyM && req.method === 'DELETE')
          return send(res, 200, await modern.revokeApiKey(db, user, Number(keyM[1])), undefined, {}, env);
        if (url.pathname === '/api/modern/dynamic-offers' && req.method === 'GET')
          return send(res, 200, await modern.dynamicOffers(db, user), undefined, {}, env);
        if (url.pathname === '/api/modern/dynamic-offers/propose' && req.method === 'POST')
          return send(res, 201, await modern.proposeDynamicOffers(db, user), undefined, {}, env);
        if (url.pathname === '/api/modern/dynamic-offers/decide' && req.method === 'POST')
          return send(res, 200, await modern.decideDynamicOffer(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/modern/abandoned-carts' && req.method === 'GET')
          return send(res, 200, await modern.abandonedCarts(db, user), undefined, {}, env);
        const cartM = url.pathname.match(/^\/api\/modern\/abandoned-carts\/(\d+)\/remind$/);
        if (cartM && req.method === 'POST')
          return send(res, 200, await modern.remindAbandonedCart(db, user, Number(cartM[1]), { env }), undefined, {}, env);
        if (url.pathname === '/api/modern/realtime' && req.method === 'GET')
          return send(res, 200, await modern.realtimeOps(db, user, { date:q.date || mv.today() }), undefined, {}, env);
        if (url.pathname === '/api/modern/integrations' && req.method === 'GET')
          return send(res, 200, await modern.integrationsBoard(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/modern/integrations' && req.method === 'POST')
          return send(res, 200, await modern.configureIntegration(db, user, await json(req), env), undefined, {}, env);
        if (url.pathname === '/api/modern/accounting-export' && req.method === 'GET')
          return send(res, 200, await modern.accountingExport(db, user,
            { provider:q.provider||'qoyod', from:q.from||null, to:q.to||null }), undefined, {}, env);

        /* ---- launch batch: first day / WhatsApp / Haseem / trials / images /
           payment readiness / weekly / external backup / morning (owner) ---- */
        if (url.pathname === '/api/launch/first-day' && req.method === 'GET')
          return send(res, 200, await launch.firstDay(db, user, { branch_id:q.branch_id||null, env }), undefined, {}, env);
        if (url.pathname === '/api/launch/first-day/confirm' && req.method === 'POST')
          return send(res, 200, await launch.confirmFirstDayStore(db, user, await json(req), env), undefined, {}, env);
        if (url.pathname === '/api/launch/whatsapp' && req.method === 'GET')
          return send(res, 200, await launch.whatsappLaunch(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/launch/haseem' && req.method === 'GET')
          return send(res, 200, await launch.haseemDraft(db, user, { from:q.from||null, to:q.to||null, env }), undefined, {}, env);
        if (url.pathname === '/api/launch/trial-clients' && req.method === 'GET')
          return send(res, 200, await launch.listTrialClients(db, user), undefined, {}, env);
        if (url.pathname === '/api/launch/trial-clients' && req.method === 'POST')
          return send(res, 201, await launch.createTrialClient(db, user, await json(req)), undefined, {}, env);
        const trialM = url.pathname.match(/^\/api\/launch\/trial-clients\/(\d+)\/followup$/);
        if (trialM && req.method === 'POST')
          return send(res, 200, await launch.followupTrialClient(db, user, Number(trialM[1]), await json(req)), undefined, {}, env);
        const launchImgM = url.pathname.match(/^\/api\/launch\/products\/(\d+)\/image$/);
        if (launchImgM && req.method === 'POST')
          return send(res, 200, await launch.saveProductImage(db, user, Number(launchImgM[1]), await json(req)), undefined, {}, env);
        if (launchImgM && req.method === 'DELETE')
          return send(res, 200, await launch.deleteProductImage(db, user, Number(launchImgM[1])), undefined, {}, env);
        const launchVidM = url.pathname.match(/^\/api\/launch\/products\/(\d+)\/video$/);
        if (launchVidM && req.method === 'POST')
          return send(res, 200, await launch.saveProductVideo(db, user, Number(launchVidM[1]), await json(req)), undefined, {}, env);
        if (launchVidM && req.method === 'DELETE')
          return send(res, 200, await launch.deleteProductVideo(db, user, Number(launchVidM[1])), undefined, {}, env);
        if (url.pathname === '/api/launch/payment/readiness' && req.method === 'GET')
          return send(res, 200, await launch.paymentReadiness(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/launch/payment/test' && req.method === 'POST')
          return send(res, 200, await launch.paymentTest(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/launch/weekly' && req.method === 'GET')
          return send(res, 200, await launch.weeklyReport(db, user, { to:q.to||null }), undefined, {}, env);
        if (url.pathname === '/api/launch/backup/external' && req.method === 'GET')
          return send(res, 200, await launch.backupExternalStatus(db, user, env), undefined, {}, env);
        if (url.pathname === '/api/launch/backup/external/run' && req.method === 'POST')
          return send(res, 200, await launch.backupExternalRun(db, user, { env }), undefined, {}, env);
        if (url.pathname === '/api/launch/morning' && req.method === 'GET')
          return send(res, 200, await launch.morningLaunch(db, user, { date:q.date||null }), undefined, {}, env);


        /* ---- electronic marketing: campaigns / automations / suggestions ---- */
        if (url.pathname === '/api/marketing/overview' && req.method === 'GET')
          return send(res, 200, await marketing.overview(db, user, await ops.getSettings(db, user.org_id), env), undefined, {}, env);
        if (url.pathname === '/api/marketing/audience/preview' && req.method === 'POST')
          return send(res, 200, await marketing.audiencePreview(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/marketing/campaigns' && req.method === 'GET')
          return send(res, 200, await marketing.listCampaigns(db, user, await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (url.pathname === '/api/marketing/campaigns' && req.method === 'POST')
          return send(res, 201, await marketing.createCampaign(db, user, await json(req), await ops.getSettings(db, user.org_id)), undefined, {}, env);
        const campM = url.pathname.match(/^\/api\/marketing\/campaigns\/(\d+)\/(approve|pause|resume|complete|cancel|dispatch|spend|results)$/);
        if (campM && req.method === 'GET' && campM[2] === 'results')
          return send(res, 200, await marketing.campaignResults(db, user, Number(campM[1]), await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (campM && req.method === 'POST') {
          const body = await json(req); const settings = await ops.getSettings(db, user.org_id);
          if (campM[2] === 'dispatch')
            return send(res, 200, await marketing.dispatchCampaign(db, user, Number(campM[1]), body,
              { settings, env, whatsappSend: ops.whatsappSend, whatsappStatus: ops.whatsappStatus }), undefined, {}, env);
          if (campM[2] === 'spend')
            return send(res, 200, await marketing.recordCampaignSpend(db, user, Number(campM[1]), body, settings), undefined, {}, env);
          return send(res, 200, await marketing.campaignAction(db, user, Number(campM[1]), campM[2], body, settings), undefined, {}, env);
        }
        if (url.pathname === '/api/marketing/automations' && req.method === 'GET')
          return send(res, 200, await marketing.listAutomations(db, user, await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (url.pathname === '/api/marketing/automations' && req.method === 'POST')
          return send(res, 201, await marketing.createAutomation(db, user, await json(req), await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (url.pathname === '/api/marketing/automations/run' && req.method === 'POST')
          return send(res, 200, await marketing.runAutomations(db, user, await json(req),
            { settings: await ops.getSettings(db, user.org_id), env,
              whatsappSend: ops.whatsappSend, whatsappStatus: ops.whatsappStatus }), undefined, {}, env);
        const autoM = url.pathname.match(/^\/api\/marketing\/automations\/(\d+)\/(approve|pause)$/);
        if (autoM && req.method === 'POST')
          return send(res, 200, await marketing.automationAction(db, user, Number(autoM[1]), autoM[2],
            await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (url.pathname === '/api/marketing/suggestions' && req.method === 'GET')
          return send(res, 200, await marketing.suggestions(db, user, await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (url.pathname === '/api/marketing/suggestions/approve' && req.method === 'POST') {
          const body = await json(req);
          return send(res, 201, await marketing.approveSuggestion(db, user, body.key,
            await ops.getSettings(db, user.org_id)), undefined, {}, env);
        }
        if (url.pathname === '/api/marketing/optouts' && req.method === 'GET')
          return send(res, 200, await marketing.listOptouts(db, user), undefined, {}, env);
        if (url.pathname === '/api/marketing/optouts' && req.method === 'POST')
          return send(res, 201, await marketing.recordOptout(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/marketing/customer-occasion' && req.method === 'POST')
          return send(res, 200, await marketing.setCustomerOccasion(db, user, await json(req)), undefined, {}, env);
        /* ---- customer management: unified file, segments, import ---- */
        if (url.pathname === '/api/crm/customers' && req.method === 'GET')
          return send(res, 200, await crm.listCustomers(db, user, q), undefined, {}, env);
        if (url.pathname === '/api/crm/customers/detail' && req.method === 'GET')
          return send(res, 200, await crm.customerDetail(db, user, q.phone), undefined, {}, env);
        if (url.pathname === '/api/crm/customers/consent' && req.method === 'POST')
          return send(res, 200, await crm.updateConsent(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/crm/import/preview' && req.method === 'POST')
          return send(res, 200, await crm.importPreview(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/crm/import/commit' && req.method === 'POST')
          return send(res, 201, await crm.importCommit(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/crm/import/template' && req.method === 'GET')
          return send(res, 200, '\uFEFF' + crm.TEMPLATE_CSV, 'text/csv; charset=utf-8',
            { 'Content-Disposition': 'attachment; filename="adra-customers-template.csv"' }, env);
        if (url.pathname === '/api/crm/recovery' && req.method === 'GET')
          return send(res, 200, await crm.recoveryReport(db, user, q), undefined, {}, env);

        /* ---- owner additions: owner only, approvals, no auto send ---- */
        if (url.pathname === '/api/owner/store-funnel' && req.method === 'GET')
          return send(res, 200, await storePlus.funnelReport(db, user, q.days), undefined, {}, env);
        if (url.pathname === '/api/marketing/first-order-coupon' && req.method === 'POST')
          return send(res, 200, await storePlus.approveFirstOrderCoupon(db, user,
            await json(req), await ops.getSettings(db, user.org_id)), undefined, {}, env);
        if (url.pathname === '/api/owner/overview' && req.method === 'GET')
          return send(res, 200, await owner.ownerOverview(db, user), undefined, {}, env);
        if (url.pathname === '/api/owner/hub' && req.method === 'GET')
          return send(res, 200, await owner.ownerHub(db, user), undefined, {}, env);
        if (url.pathname === '/api/owner/morning' && req.method === 'GET')
          return send(res, 200, await owner.morningSummary(db, user), undefined, {}, env);
        if (url.pathname === '/api/owner/morning/generate' && req.method === 'POST')
          return send(res, 200, await owner.morningSummary(db, user, { force:true }), undefined, {}, env);
        if (url.pathname === '/api/owner/alerts/check' && req.method === 'POST')
          return send(res, 200, await owner.ownerAlertsCheck(db, user), undefined, {}, env);
        if (url.pathname === '/api/owner/comparison' && req.method === 'GET')
          return send(res, 200, await owner.comparison(db, user, { days:Number(q.days||7) }), undefined, {}, env);
        if (url.pathname === '/api/owner/goals' && req.method === 'GET')
          return send(res, 200, await owner.listGoals(db, user), undefined, {}, env);
        if (url.pathname === '/api/owner/goals' && req.method === 'POST')
          return send(res, 201, await owner.setGoal(db, user, await json(req)), undefined, {}, env);
        const goalM = url.pathname.match(/^\/api\/owner\/goals\/(\d+)$/);
        if (goalM && req.method === 'DELETE')
          return send(res, 200, await owner.deleteGoal(db, user, Number(goalM[1])), undefined, {}, env);
        if (url.pathname === '/api/owner/approvals' && req.method === 'GET')
          return send(res, 200, await owner.approvals(db, user), undefined, {}, env);
        if (url.pathname === '/api/owner/approvals/decide' && req.method === 'POST')
          return send(res, 200, await owner.decideApproval(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/owner/map' && req.method === 'GET')
          return send(res, 200, await owner.ownerMap(db, user), undefined, {}, env);
        if (url.pathname === '/api/owner/profit' && req.method === 'GET')
          return send(res, 200, await owner.ownerProfit(db, user, { days:Number(q.days||7) }), undefined, {}, env);
        if (url.pathname === '/api/owner/decisions' && req.method === 'GET')
          return send(res, 200, await owner.decisionLog(db, user), undefined, {}, env);
        if (url.pathname === '/api/owner/emergency' && req.method === 'GET')
          return send(res, 200, await owner.emergencyState(db, user), undefined, {}, env);
        if (url.pathname === '/api/owner/emergency' && req.method === 'POST')
          return send(res, 200, await owner.emergencyStop(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/owner/assistant' && req.method === 'POST')
          return send(res, 200, await owner.ownerAssistant(db, user, await json(req)), undefined, {}, env);
        /* ---- smart decision layer: proposals execute only after owner approval ---- */
        if (url.pathname === '/api/smart/overview') return send(res, 200, await smart.overview(db, user), undefined, {}, env);
        if (url.pathname === '/api/smart/owner-board') return send(res, 200, await smart.ownerBoard(db, user), undefined, {}, env);
        if (url.pathname === '/api/smart/anomalies') return send(res, 200, await smart.anomalies(db, user), undefined, {}, env);
        if (url.pathname === '/api/smart/prep' && req.method === 'GET') {
          const target = q.date || ops.addDays(mv.today(), 1);
          const prep = await smart.getPrepOrder(db, user, target);
          if (q.format === 'csv') return send(res, 200, await smart.prepOrderCsv(db, user, target), 'text/csv; charset=utf-8',
            { 'Content-Disposition': `attachment; filename="adra-prep-${target}.csv"` }, env);
          return send(res, 200, prep || { target_date: target, status: 'none', lines: [] }, undefined, {}, env);
        }
        if (url.pathname === '/api/smart/prep/generate' && req.method === 'POST')
          return send(res, 201, await smart.generatePrepOrder(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/smart/prep/approve' && req.method === 'POST') {
          const body = await json(req);
          return send(res, 200, await smart.approvePrepOrder(db, user, body.target_date), undefined, {}, env);
        }
        if (url.pathname === '/api/smart/offers' && req.method === 'GET')
          return send(res, 200, await smart.offerSuggestions(db, user), undefined, {}, env);
        if (url.pathname === '/api/smart/offers/propose' && req.method === 'POST')
          return send(res, 201, await smart.offerSuggestions(db, user, { createProposals: true }), undefined, {}, env);
        if (url.pathname === '/api/smart/offers/impact')
          return send(res, 200, await smart.offerImpact(db, user, q.code), undefined, {}, env);
        if (url.pathname === '/api/smart/churn' && req.method === 'GET')
          return send(res, 200, await smart.churnRisk(db, user), undefined, {}, env);
        if (url.pathname === '/api/smart/churn/propose' && req.method === 'POST')
          return send(res, 201, await smart.churnRisk(db, user, { createProposals: true }), undefined, {}, env);
        if (url.pathname === '/api/smart/assignment' && req.method === 'POST')
          return send(res, 200, await smart.assignmentSuggestion(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/smart/route')
          return send(res, 200, await smart.courierRoute(db, user, { courier_id: q.courier_id ? Number(q.courier_id) : null }), undefined, {}, env);
        if (url.pathname === '/api/smart/occasions')
          return send(res, 200, await smart.occasionForecast(db, user), undefined, {}, env);
        if (url.pathname === '/api/smart/photo-reviews' && req.method === 'GET')
          return send(res, 200, { rows: await smart.listPhotoReviews(db, user, { status: q.status || null }) }, undefined, {}, env);
        if (url.pathname === '/api/smart/photo-reviews' && req.method === 'POST')
          return send(res, 201, await smart.createPhotoReview(db, user, await json(req)), undefined, {}, env);
        const photoM = url.pathname.match(/^\/api\/smart\/photo-reviews\/(\d+)\/review$/);
        if (photoM && req.method === 'POST')
          return send(res, 200, await smart.reviewPhoto(db, user, Number(photoM[1]), await json(req)), undefined, {}, env);
        if (url.pathname === '/api/smart/costs' && req.method === 'GET')
          return send(res, 200, await smart.listCosts(db, user), undefined, {}, env);
        if (url.pathname === '/api/smart/costs' && req.method === 'POST')
          return send(res, 200, await smart.setProductCost(db, user, await json(req)), undefined, {}, env);
        if (url.pathname === '/api/smart/profitability')
          return send(res, 200, await smart.profitability(db, user, { from: q.from || null, to: q.to || null }), undefined, {}, env);
        if (url.pathname === '/api/smart/proposals' && req.method === 'GET')
          return send(res, 200, { rows: await smart.listProposals(db, user, { status: q.status || null }) }, undefined, {}, env);
        if (url.pathname === '/api/smart/proposals' && req.method === 'POST')
          return send(res, 201, await smart.createProposal(db, user, await json(req)), undefined, {}, env);
        const propM = url.pathname.match(/^\/api\/smart\/proposals\/(\d+)\/(approve|reject)$/);
        if (propM && req.method === 'POST')
          return send(res, 200, await smart.decideProposal(db, user, Number(propM[1]), propM[2] === 'approve'), undefined, {}, env);
        /* ---- app sections: home badges / cashier / warehouse / factory ---- */
        if (url.pathname === '/api/home' && req.method === 'GET')
          return send(res, 200, await apps.homeSummary(db, user), undefined, {}, env);
        if (url.pathname === '/api/pos/sales' && req.method === 'GET')
          return send(res, 200, await apps.listPosSales(db, user,
            { date: q.date || null, branch_id: q.branch_id ? Number(q.branch_id) : null }), undefined, {}, env);
        if (url.pathname === '/api/pos/sales' && req.method === 'POST') {
          await json(req).catch(()=>({}));
          return send(res, 410, { error:'الكاشير مخصص لطلبات التوصيل فقط: اقبل طلب المتجر وأسنده لمندوب؛ بيع الاستلام الفوري موقوف والمبيعات السابقة محفوظة في الأرشيف والإغلاق' }, undefined, {}, env);
        }
        if (url.pathname === '/api/warehouse' && req.method === 'GET')
          return send(res, 200, await apps.warehouse(db, user, { date: q.date || null }), undefined, {}, env);
        if (url.pathname === '/api/factory-orders' && req.method === 'GET')
          return send(res, 200, await apps.listFactoryOrders(db, user,
            { status: q.status || null, branch_id: q.branch_id ? Number(q.branch_id) : null }), undefined, {}, env);
        if (url.pathname === '/api/factory-orders' && req.method === 'POST')
          return send(res, 201, await apps.createFactoryOrder(db, user, await json(req)), undefined, {}, env);
        const facM = url.pathname.match(/^\/api\/factory-orders\/(\d+)\/transition$/);
        if (facM && req.method === 'POST')
          return send(res, 200, await apps.transitionFactoryOrder(db, user, Number(facM[1]), await json(req)), undefined, {}, env);
        /* ---- lab app + purchasing app ---- */
        if (url.pathname === '/api/lab/labs' && req.method === 'GET') {
          await labAccess.ensureLabs(db,user.org_id);
          const allowed=await labAccess.allowedLabKeys(db,user);
          const labs=(await labAccess.listLabsRaw(db,user.org_id)).filter(l=>allowed.includes(l.lab_key));
          return send(res,200,{labs},undefined,{},env);
        }
        if (url.pathname === '/api/lab/labs' && req.method === 'POST')
          return send(res,201,await labAccess.createLab(db,user,await json(req)),undefined,{},env);
        if (url.pathname === '/api/lab/board' && req.method === 'GET')
          return send(res,200,await opsPlus.labBoard(db,user,{date:q.date||date,lab_key:q.lab_key||null}),undefined,{},env);
        if (url.pathname === '/api/lab/production' && req.method === 'POST')
          return send(res,200,await opsPlus.saveLabProduction(db,user,await json(req)),undefined,{},env);
        if (url.pathname === '/api/lab/dispatch' && req.method === 'POST')
          return send(res,201,await opsPlus.createLabDispatch(db,user,await json(req)),undefined,{},env);
        if (url.pathname === '/api/purchases/board' && req.method === 'GET')
          return send(res,200,await opsPlus.purchaseBoard(db,user),undefined,{},env);
        if (url.pathname === '/api/suppliers' && req.method === 'GET')
          return send(res,200,{rows:await opsPlus.listSuppliers(db,user)},undefined,{},env);
        if (url.pathname === '/api/suppliers' && req.method === 'POST')
          return send(res,201,await opsPlus.createSupplier(db,user,await json(req)),undefined,{},env);
        if (url.pathname === '/api/purchases' && req.method === 'POST')
          return send(res,201,await opsPlus.createPurchase(db,user,await json(req)),undefined,{},env);
        if (url.pathname === '/api/purchases/material-stock/adjust' && req.method === 'POST')
          return send(res,200,await opsPlus.adjustMaterialStock(db,user,await json(req)),undefined,{},env);
        const purM = url.pathname.match(/^\/api\/purchases\/(\d+)\/(decide|ordered|receive|cancel)$/);
        if (purM && req.method === 'POST') {
          const body=await json(req); const id=Number(purM[1]);
          if(purM[2]==='decide') return send(res,200,await opsPlus.decidePurchaseOwner(db,user,{id,...body}),undefined,{},env);
          if(purM[2]==='ordered') return send(res,200,await opsPlus.markPurchaseOrdered(db,user,id),undefined,{},env);
          if(purM[2]==='receive') return send(res,200,await opsPlus.receivePurchase(db,user,id,body),undefined,{},env);
          return send(res,200,await opsPlus.cancelPurchase(db,user,id),undefined,{},env);
        }
        const invFileM = url.pathname.match(/^\/api\/supplier-invoices\/(\d+)\/file$/);
        if (invFileM && req.method === 'GET') {
          const r=await opsPlus.getSupplierInvoiceFile(db,user,Number(invFileM[1]));
          if(!r)return send(res,404,{error:'ملف فاتورة غير موجود'},undefined,{},env);
          return send(res,200,r.data,r.mime,{'Content-Disposition':`inline; filename="${r.filename.replace(/[^\w.\-]/g,'_')}"`,'Cache-Control':'private, no-store'},env);
        }
        if (url.pathname === '/api/backup' && req.method === 'POST') {
          if (user.role !== 'owner') return send(res, 403, { error: 'النسخ الاحتياطي للإدارة العليا' }, undefined, {}, env);
          if (db.engine !== 'sqlite') return send(res, 501, { error: POSTGRES_BACKUP_MSG }, undefined, {}, env);
          const dest = path.join(process.env.ADRA_DATA_DIR || path.join(__dirname, '..', 'data'), 'backups',
            `adra-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
          await backupDb(db, dest); const v = verifyBackup(dest);
          await audit(db, { orgId: user.org_id, userId: user.id, action: 'backup.create', details: { file: path.basename(dest), ...v } });
          return send(res, 200, { file: path.basename(dest), ...v }, undefined, {}, env);
        }
        if (url.pathname === '/api/approvals' && req.method === 'GET')
          return send(res, 200, { rows: await db.prepare('SELECT * FROM approvals WHERE org_id=? ORDER BY id DESC LIMIT 50').all(user.org_id) }, undefined, {}, env);
        const appr = url.pathname.match(/^\/api\/approvals\/(\d+)\/(approve|reject)$/);
        if (appr && req.method === 'POST') {
          if (user.role !== 'owner') return send(res, 403, { error: 'الموافقة للإدارة العليا فقط' }, undefined, {}, env);
          const status = appr[2] === 'approve' ? 'approved' : 'rejected';
          const r = await db.prepare("UPDATE approvals SET status=?,decided_by=?,decided_at=? WHERE id=? AND org_id=? AND status='pending'")
            .run(status, user.id, now(), Number(appr[1]), user.org_id);
          await audit(db, { orgId: user.org_id, userId: user.id, action: `approval.${status}`, entity: `approval:${appr[1]}` });
          return send(res, Number(r.changes) ? 200 : 404, { ok: !!Number(r.changes), status }, undefined, {}, env);
        }
        if (url.pathname === '/api/audit') {
          if (user.role !== 'owner') return send(res, 403, { error: 'سجل التدقيق للإدارة العليا' }, undefined, {}, env);
          return send(res, 200, { rows: await db.prepare('SELECT * FROM audit_log WHERE org_id=? ORDER BY id DESC LIMIT 100').all(user.org_id) }, undefined, {}, env);
        }
        if (url.pathname === '/api/corrections')
          return send(res, 200, { rows: await db.prepare(`SELECT c.*,u.name user_name,p.name product FROM day_corrections c
            JOIN users u ON u.id=c.user_id JOIN day_lines l ON l.id=c.line_id JOIN products p ON p.id=l.product_id
            JOIN branch_days d ON d.id=c.day_id WHERE d.org_id=? ORDER BY c.id DESC LIMIT 100`).all(user.org_id) }, undefined, {}, env);

        /* ---- X20: system/store/courier/lab twenty ---- */
        if (url.pathname.startsWith('/api/owner/') && ['exceptions','forecast-tomorrow','profitability','audit-trail','channels','dual-approvals'].some(k=>url.pathname.startsWith('/api/owner/'+k))) {
          if (user.role !== 'owner') return send(res,403,{error:'للمالك فقط'},undefined,{},env);
          if (url.pathname === '/api/owner/exceptions' && req.method==='GET')
            return send(res,200,await x20System.ownerExceptions(db,user.org_id,new Date().toISOString()),undefined,{},env);
          if (url.pathname === '/api/owner/forecast-tomorrow' && req.method==='GET')
            return send(res,200,await x20System.forecastTomorrow(db,user.org_id,q.date||null),undefined,{},env);
          if (url.pathname === '/api/owner/profitability' && req.method==='GET')
            return send(res,200,await x20System.profitability(db,user.org_id,q.from||null,q.to||null),undefined,{},env);
          if (url.pathname === '/api/owner/audit-trail' && req.method==='GET')
            return send(res,200,await x20System.auditTrail(db,user.org_id,{action:q.action,user_id:q.user_id?Number(q.user_id):undefined,entity:q.entity,from:q.from,to:q.to,limit:q.limit?Number(q.limit):undefined,offset:q.offset?Number(q.offset):undefined}),undefined,{},env);
          if (url.pathname === '/api/owner/channels' && req.method==='GET')
            return send(res,200,await x20Store.channelsModel(db,user.org_id),undefined,{},env);
          if (url.pathname === '/api/owner/channels/import' && req.method==='POST')
            return send(res,201,await x20Store.importChannelOrder(db,user.org_id,await json(req)),undefined,{},env);
          if (url.pathname === '/api/owner/channels/listing' && req.method==='POST')
            return send(res,200,await x20Store.upsertChannelListing(db,user.org_id,await json(req)),undefined,{},env);
          if (url.pathname === '/api/owner/recovery' && req.method==='GET')
            return send(res,200,await x20Store.recoveryCandidates(db,user.org_id,{inactive_days:q.inactive_days?Number(q.inactive_days):undefined}),undefined,{},env);
          if (url.pathname === '/api/owner/dual-approvals' && req.method==='GET')
            return send(res,200,await x20System.listDualApprovals(db,user.org_id,{status:q.status||undefined}),undefined,{},env);
          if (url.pathname === '/api/owner/dual-approvals' && req.method==='POST') {
            const b=await json(req);
            return send(res,201,await x20System.requestDualApproval(db,user.org_id,{...b,requested_by:user.id}),undefined,{},env);
          }
          const daM=url.pathname.match(/^\/api\/owner\/dual-approvals\/(\d+)\/decide$/);
          if (daM && req.method==='POST') {
            const b=await json(req);
            return send(res,200,await x20System.decideDualApproval(db,user.org_id,Number(daM[1]),{...b,decided_by:user.id}),undefined,{},env);
          }
        }
        if (url.pathname.startsWith('/api/courier/') && ['batch','cash-settlement','eta','incentives','safety'].includes(url.pathname.split('/')[3])) {
          const courierId = user.role==='courier' ? user.id : (q.courier_id?Number(q.courier_id):user.id);
          if (url.pathname === '/api/courier/batch' && req.method==='GET') {
            const rows=await db.prepare("SELECT * FROM orders WHERE org_id=? AND courier_id=? AND status IN ('confirmed','preparing','ready','out_for_delivery') ORDER BY created_at").all(user.org_id,courierId);
            return send(res,200,x20Courier.batchOrders(rows),undefined,{},env);
          }
          if (url.pathname === '/api/courier/cash-settlement' && req.method==='GET')
            return send(res,200,await x20Courier.cashSettlement(db,user.org_id,courierId,{date:q.date||date,branchId:q.branch_id?Number(q.branch_id):undefined}),undefined,{},env);
          if (url.pathname === '/api/courier/cash-settlement' && req.method==='POST') {
            const b=await json(req);
            return send(res,200,await x20Courier.cashSettlement(db,user.org_id,courierId,{shiftId:b.shift_id||undefined,date:b.date||date,branchId:b.branch_id?Number(b.branch_id):undefined,receivedSar:b.received_sar,recordedBy:user.id}),undefined,{},env);
          }
          if (url.pathname === '/api/courier/eta' && req.method==='GET') {
            const o=await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(Number(q.order_id||0),user.org_id);
            if(!o) return send(res,404,{error:'طلب غير موجود'},undefined,{},env);
            if(user.role==='courier' && Number(o.courier_id)!==Number(user.id)) return send(res,403,{error:'طلب غير مسند إليك'},undefined,{},env);
            const u=await db.prepare('SELECT location_sharing,location_lat,location_lng,location_updated_at FROM users WHERE id=?').get(o.courier_id||courierId);
            const loc=u&&Number(u.location_sharing)===1?{lat:Number(u.location_lat),lng:Number(u.location_lng),sharing:true,updated_at:u.location_updated_at}:null;
            const eta=x20Courier.etaForOrder(o,loc,new Date());
            return send(res,200,{eta,delay:x20Courier.delayNotice(o,eta,new Date())},undefined,{},env);
          }
          if (url.pathname === '/api/courier/incentives' && req.method==='GET')
            return send(res,200,await x20Courier.courierIncentives(db,user.org_id,courierId,q.period||undefined),undefined,{},env);
          if (url.pathname === '/api/courier/safety' && req.method==='POST') {
            const b=await json(req);
            if(b.kind==='check') return send(res,200,await x20Courier.safetyCheck(db,user.org_id,courierId,b.location||null,new Date()),undefined,{},env);
            return send(res,201,await x20Courier.raiseSafetyAlert(db,user.org_id,courierId,{note:b.note,orderId:b.order_id,location:b.location,clientKey:b.client_key}),undefined,{},env);
          }
        }
        if (url.pathname.startsWith('/api/lab/') && ['plan','batches','yield','qc','raw-draft','production-log'].includes(url.pathname.split('/')[3])) {
          const labKey=q.lab_key||null;
          if (labKey) await labAccess.assertLabAccess(db,user,labKey);
          if (url.pathname === '/api/lab/plan' && req.method==='GET')
            return send(res,200,await x20Lab.dailyProductionPlan(db,user.org_id,labKey,q.date||date),undefined,{},env);
          if (url.pathname === '/api/lab/batches' && req.method==='GET') {
            const list=await x20Lab.listBatches(db,user.org_id,{lab_key:labKey||undefined});
            return send(res,200,{...list,expiry:await x20Lab.expiryAlerts(db,user.org_id,{lab_key:labKey||undefined})},undefined,{},env);
          }
          if (url.pathname === '/api/lab/batches' && req.method==='POST') {
            const b=await json(req); if(b.lab_key) await labAccess.assertLabAccess(db,user,b.lab_key);
            if(b.action==='fifo') return send(res,200,await x20Lab.fifoAllocate(db,user.org_id,b),undefined,{},env);
            return send(res,201,await x20Lab.createBatch(db,user.org_id,b),undefined,{},env);
          }
          if (url.pathname === '/api/lab/yield' && req.method==='GET')
            return send(res,200,await x20Lab.yieldReport(db,user.org_id,{date:q.date||undefined,lab_key:labKey||undefined}),undefined,{},env);
          if (url.pathname === '/api/lab/production-log' && req.method==='POST')
            return send(res,201,await x20Lab.recordProductionLog(db,user.org_id,await json(req)),undefined,{},env);
          if (url.pathname === '/api/lab/qc' && req.method==='GET')
            return send(res,200,await x20Lab.listQcChecks(db,user.org_id,{lab_key:labKey||undefined,batch_id:q.batch_id?Number(q.batch_id):undefined}),undefined,{},env);
          if (url.pathname === '/api/lab/qc' && req.method==='POST')
            return send(res,201,await x20Lab.recordQcCheck(db,user.org_id,await json(req)),undefined,{},env);
          if (url.pathname === '/api/lab/raw-draft' && req.method==='GET')
            return send(res,200,await x20Lab.getRawDraft(db,user.org_id,q.date||date),undefined,{},env);
          if (url.pathname === '/api/lab/raw-draft' && req.method==='POST') {
            const b=await json(req);
            return send(res,200,await x20Lab.rawMaterialDraft(db,user.org_id,b.date||date,b),undefined,{},env);
          }
        }

        /* ---- Field-best eight (2026-12-22) ---- */
        if (url.pathname.startsWith('/api/field/')) {
          const seg=url.pathname.split('/')[3];
          if (seg==='config' && req.method==='GET')
            return send(res,200,await fieldBest.getConfig(db,user.org_id),undefined,{},env);
          if (seg==='config' && req.method==='POST')
            return send(res,200,await fieldBest.setConfig(db,user,await json(req)),undefined,{},env);
          if (seg==='gate' && req.method==='GET')
            return send(res,200,await fieldBest.branchGate(db,user.org_id,Number(q.branch_id||0),
              {fulfillment:q.fulfillment||'delivery',date:q.date||date}),undefined,{},env);
          if (seg==='invoices' && req.method==='GET')
            return send(res,200,await fieldBest.listInvoices(db,user.org_id),undefined,{},env);
          if (seg==='invoices' && req.method==='POST')
            return send(res,201,await fieldBest.createInvoiceDraft(db,user,await json(req)),undefined,{},env);
          const invM=url.pathname.match(/^\/api\/field\/invoices\/(\d+)\/approve$/);
          if (invM && req.method==='POST')
            return send(res,200,await fieldBest.approveInvoice(db,user,Number(invM[1]),await json(req)),undefined,{},env);
          if (seg==='labor' && req.method==='GET')
            return send(res,200,await fieldBest.laborPlan(db,user.org_id,{branch_id:q.branch_id?Number(q.branch_id):null}),undefined,{},env);
          if (seg==='labor' && req.method==='POST')
            return send(res,201,await fieldBest.createLaborDraft(db,user,await json(req)),undefined,{},env);
          if (seg==='route' && req.method==='GET')
            return send(res,200,await fieldBest.promiseRoute(db,user,{courier_id:q.courier_id?Number(q.courier_id):null}),undefined,{},env);
          if (seg==='lab' && req.method==='GET')
            return send(res,200,await fieldBest.labFefo(db,user.org_id),undefined,{},env);
          const recM=url.pathname.match(/^\/api\/field\/lab\/(\d+)\/recall$/);
          if (recM && req.method==='POST')
            return send(res,200,await fieldBest.recallBatch(db,user,Number(recM[1]),await json(req)),undefined,{},env);
          const trM=url.pathname.match(/^\/api\/field\/lab\/trace\/(.+)$/);
          if (trM && req.method==='GET')
            return send(res,200,await fieldBest.batchTrace(db,user.org_id,decodeURIComponent(trM[1])),undefined,{},env);
          if (seg==='health' && req.method==='GET') {
            if(user.role!=='owner') return send(res,403,{error:'صحة النظام للمالك فقط'},undefined,{},env);
            return send(res,200,await fieldBest.health(db,user.org_id),undefined,{},env); }
          if (seg==='health' && req.method==='POST') {
            const b=await json(req);
            await fieldBest.recordHealth(db,user.org_id,b.kind||'client_error',b.detail,b.ms??null);
            return send(res,201,{ok:true},undefined,{},env); }
          if (seg==='backup' && req.method==='POST') {
            if(user.role!=='owner') return send(res,403,{error:'النسخ للمالك فقط'},undefined,{},env);
            return send(res,200,await fieldBest.logicalBackup(db,user),undefined,{},env); }
          if (seg==='qr' && req.method==='GET')
            return send(res,200,await fieldBest.branchQr(db,user.org_id),undefined,{},env);
          return send(res,404,{error:'مسار أفضل المجال غير موجود'},undefined,{},env);
        }

        /* ---- Ideas 15 (2026-12-22) ---- */
        if (url.pathname.startsWith('/api/ideas/')) {
          const seg=url.pathname.split('/')[3];
          const idM=url.pathname.match(/^\/api\/ideas\/[a-z-]+\/(\d+)\/(\w[\w-]*)$/);
          if (seg==='board' && req.method==='GET')
            return send(res,200,await ideas15.board(db,user,env),undefined,{},env);
          if (seg==='config' && req.method==='GET')
            return send(res,200,await ideas15.getConfig(db,user.org_id),undefined,{},env);
          if (seg==='config' && req.method==='POST')
            return send(res,200,await ideas15.setConfig(db,user,await json(req)),undefined,{},env);
          if (seg==='subscriptions' && url.pathname.endsWith('/generate') && req.method==='POST')
            return send(res,200,await ideas15.generateSubscriptionDrafts(db,user,await json(req)),undefined,{},env);
          if (seg==='subscription-drafts' && idM && req.method==='POST')
            return send(res,200,await ideas15.approveSubscriptionDraft(db,user,Number(idM[1])),undefined,{},env);
          if (seg==='occasions' && idM && req.method==='POST')
            return send(res,200,await ideas15.confirmOccasionBooking(db,user,Number(idM[1])),undefined,{},env);
          if (seg==='companies' && req.method==='POST' && !idM)
            return send(res,201,await ideas15.createCompany(db,user,await json(req)),undefined,{},env);
          if (seg==='company-orders' && req.method==='POST')
            return send(res,201,await ideas15.recordCompanyOrder(db,user,await json(req)),undefined,{},env);
          if (seg==='companies' && idM && req.method==='GET')
            return send(res,200,await ideas15.companyStatement(db,user,Number(idM[1]),q.period),undefined,{},env);
          if (seg==='quiet' && req.method==='GET')
            return send(res,200,await ideas15.quietHours(db,user.org_id,{branch_id:q.branch_id?Number(q.branch_id):null}),undefined,{},env);
          if (seg==='quiet-offers' && req.method==='POST' && !idM)
            return send(res,201,await ideas15.createQuietOffer(db,user,await json(req)),undefined,{},env);
          if (seg==='quiet-offers' && idM && req.method==='POST')
            return send(res,200,await ideas15.approveQuietOffer(db,user,Number(idM[1]),await json(req)),undefined,{},env);
          if (seg==='forecast' && req.method==='GET')
            return send(res,200,await ideas15.forecastFactors(db,user,{date:q.date||undefined}),undefined,{},env);
          if (seg==='batching' && req.method==='GET')
            return send(res,200,await ideas15.batchingCandidates(db,user),undefined,{},env);
          if (seg==='cash-leak' && req.method==='GET')
            return send(res,200,await ideas15.cashLeak(db,user,{days:Number(q.days||14)}),undefined,{},env);
          if (seg==='group-buys' && req.method==='POST' && !idM)
            return send(res,201,await ideas15.createGroupBuy(db,user,await json(req)),undefined,{},env);
          if (seg==='group-quotes' && req.method==='POST')
            return send(res,201,await ideas15.addGroupQuote(db,user,await json(req)),undefined,{},env);
          if (seg==='group-buys' && idM && req.method==='POST')
            return send(res,200,await ideas15.approveGroupBuy(db,user,Number(idM[1]),await json(req)),undefined,{},env);
          if (seg==='ratings' && req.method==='GET')
            return send(res,200,await ideas15.itemRatingSummary(db,user),undefined,{},env);
          if (seg==='compensations' && req.method==='POST' && !idM)
            return send(res,201,await ideas15.createCompensation(db,user,await json(req)),undefined,{},env);
          if (seg==='compensations' && idM && req.method==='POST')
            return send(res,200,await ideas15.approveCompensation(db,user,Number(idM[1]),await json(req)),undefined,{},env);
          if (seg==='trials' && req.method==='POST' && !idM)
            return send(res,201,await ideas15.createTrial(db,user,await json(req)),undefined,{},env);
          if (seg==='trials' && idM && req.method==='POST')
            return send(res,200,await ideas15.startTrial(db,user,Number(idM[1])),undefined,{},env);
          if (seg==='marketplace' && req.method==='GET')
            return send(res,200,await ideas15.marketplace(db,user.org_id,env),undefined,{},env);
          return send(res,404,{error:'مسار أفكار أدرى غير موجود'},undefined,{},env);
        }
        return send(res, 404, { error: 'غير موجود' }, undefined, {}, env);
      }
      // Static files (local dev; on Vercel public/ is served by the platform).
      const file = url.pathname === '/' ? 'index.html' : (url.pathname === '/store' || /^\/store\/[a-z0-9-]+$/.test(url.pathname)) ? 'store.html'
        : url.pathname === '/courier' ? 'courier.html' : url.pathname === '/landing' ? 'landing.html' : url.pathname === '/customer' ? 'customer.html' : decodeURIComponent(url.pathname.slice(1));
      const fp = path.join(PUB, file);
      if (!(fp === PUB || fp.startsWith(PUB + path.sep)) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory())
        return send(res, 404, 'غير موجود', 'text/plain; charset=utf-8', {}, env);
      return send(res, 200, fs.readFileSync(fp), MIME[path.extname(fp)] || 'application/octet-stream', {}, env);
    } catch (e) {
      const code = e.code === 'FORBIDDEN' ? 403 : e.code === 'NOT_FOUND' ? 404
        : e.code === 'VALIDATION' || e.code === 'CLOSED' ? 422
        : e.code === 'TOO_LARGE' ? 413 : ['BACKUP_POSTGRES','PAYMENT_NOT_CONFIGURED','PHONE_NOT_CONFIGURED','INTEGRATION_NOT_CONFIGURED'].includes(e.code) ? 501 : ['PAYMENT_PROVIDER','AI_PROVIDER','STT_PROVIDER'].includes(e.code) ? 502 : 500;
      if (code === 500) { console.error('ADRA handler error:', e); fieldBest.recordHealth(db,null,'api_500',e.message).catch(()=>{}); }
      if (!res.headersSent) return send(res, code, { error: e.message }, undefined, {}, env);
      res.end();
    }
  };
}

/* Default handler: lazy one-time DB connect + schema + seed per instance. */
let defaultHandlerPromise = null;
function getDefaultHandler() {
  if (!defaultHandlerPromise) {
    defaultHandlerPromise = (async () => {
      const db = openDb(); // fatal in production without DATABASE_URL (by design)
      await db.ready();
      try { await seed(db); }
      catch (e) { await seed(db); } // concurrent cold-start seed race: retry once
      return createHandler({ db });
    })();
    defaultHandlerPromise.catch(() => { defaultHandlerPromise = null; });
  }
  return defaultHandlerPromise;
}
async function handler(req, res) {
  try {
    const h = await getDefaultHandler();
    return h(req, res);
  } catch (e) {
    console.error('ADRA init error:', e);
    return send(res, 500, { error: e.message });
  }
}

if (require.main === module) {
  const port = Number(process.env.PORT || 4173);
  http.createServer(handler).listen(port, () => console.log(`ADRA local: http://localhost:${port}`));
}
module.exports = { handler, createHandler, securityHeaders };
