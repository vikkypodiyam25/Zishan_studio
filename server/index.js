import dotenv from 'dotenv';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multer from 'multer';
import Razorpay from 'razorpay';
import { Pool } from 'pg';
import { quoteShipment, createShipment, trackShipment, listCountries } from './shiprocket.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Vite projects commonly keep local server settings in .env.local. Load it
// before .env so the local values win while shared defaults can fill gaps.
dotenv.config({ path: path.join(root, '.env.local') });
dotenv.config({ path: path.join(root, '.env') });
const mediaDir = path.resolve(process.env.MEDIA_DIR || (process.env.VERCEL
  ? path.join(process.env.TMPDIR || '/tmp', 'zishan-studio-uploads')
  : path.join(root, 'uploads')));
const app = express();
const port = Number(process.env.API_PORT || 3001);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : undefined });
const cookieName = 'zs_session';
const razorpay = process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
  ? new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET }) : null;

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required by the commerce API.');
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error('Set JWT_SECRET to a random value of at least 32 characters.');

app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: process.env.CLIENT_ORIGIN || 'http://localhost:5173', credentials: true }));
app.use('/media', express.static(mediaDir, { maxAge: '7d' }));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });
const apiLimiter = rateLimit({ windowMs: 60 * 1000, limit: 150, standardHeaders: true, legacyHeaders: false });
app.use('/api', apiLimiter);
let vercelInitialization;
if (process.env.VERCEL) app.use('/api', async (_req, res, next) => {
  try {
    if (!vercelInitialization) vercelInitialization = initializeApi().catch(error => { vercelInitialization = null; throw error; });
    await vercelInitialization;
    next();
  } catch (error) {
    console.error('Vercel API initialization failed:', error.message);
    res.status(503).json({ error: 'The store API could not connect to its production database.' });
  }
});

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map(part => {
    const i = part.indexOf('=');
    return [part.slice(0, i).trim(), decodeURIComponent(part.slice(i + 1).trim())];
  }));
}
function issueToken(user) {
  return jwt.sign({ sub: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '7d', issuer: 'zishan-studio' });
}
function setSession(res, user) {
  res.cookie(cookieName, issueToken(user), { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: 7 * 24 * 60 * 60 * 1000 });
}
function auth(required = true) {
  return async (req, res, next) => {
    try {
      const token = cookies(req)[cookieName] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!token) return required ? res.status(401).json({ error: 'Sign in to continue.' }) : next();
      const claims = jwt.verify(token, process.env.JWT_SECRET, { issuer: 'zishan-studio' });
      const result = await pool.query('SELECT id,email,name,phone,role FROM users WHERE id=$1', [claims.sub]);
      if (!result.rowCount) return res.status(401).json({ error: 'Session is no longer valid.' });
      req.user = result.rows[0];
      next();
    } catch { res.status(401).json({ error: 'Please sign in again.' }); }
  };
}
function admin(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Administrator access required.' });
  next();
}
const adminAuth = [auth(), admin];
function fail(res, error, status = 400) { return res.status(status).json({ error: error?.message || 'Request failed.' }); }
function cleanProduct(row) {
  return { id: row.id, name: row.name, slug: row.slug, category: row.category, description: row.description,
    price: Number(row.price_paise) / 100, currency: row.currency, image: row.image_url, sizes: row.sizes || [],
    colors: row.colors || [], stock: Number(row.stock), weightGrams: Number(row.weight_grams),
    dimensions: { length: Number(row.length_cm), width: Number(row.width_cm), height: Number(row.height_cm) },
    hsnCode: row.hsn_code, published: row.published };
}
function slugify(value) { return value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || crypto.randomUUID(); }
function addressCheck(a) {
  if (!a || !a.line1 || !a.city || !a.state || !a.country || !a.countryCode || !a.phone) throw new Error('Complete the delivery address, phone, city, state and country.');
  const countryCode = String(a.countryCode).toUpperCase();
  if (countryCode === 'IN' && !/^\d{6}$/.test(String(a.postalCode || ''))) throw new Error('Enter a valid 6-digit Indian PIN code.');
  if (countryCode !== 'IN' && String(a.postalCode || '').length > 20) throw new Error('Postal code is too long.');
  return { line1: String(a.line1).slice(0, 190), line2: String(a.line2 || '').slice(0, 190), city: String(a.city).slice(0, 80), state: String(a.state).slice(0, 80), country: String(a.country).slice(0, 80), countryCode, postalCode: String(a.postalCode || '').slice(0, 20), phone: String(a.phone).slice(0, 25) };
}
async function cartSnapshot(items, client) {
  if (!Array.isArray(items) || !items.length || items.length > 30) throw new Error('Your cart is empty or contains too many items.');
  const ids = [...new Set(items.map(x => String(x.id)))];
  const found = await client.query('SELECT * FROM products WHERE id=ANY($1::uuid[]) AND published=true FOR UPDATE', [ids]);
  if (found.rowCount !== ids.length) throw new Error('A product in your cart is no longer available.');
  const map = new Map(found.rows.map(row => [row.id, row]));
  const normalized = items.map(item => {
    const product = map.get(String(item.id));
    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) throw new Error('Product quantity must be between 1 and 20.');
    if (product.stock < quantity) throw new Error(`${product.name} has only ${product.stock} available.`);
    const size = String(item.size || ''); const color = String(item.color || '');
    if (size && product.sizes.length && !product.sizes.includes(size)) throw new Error(`Size ${size} is not available for ${product.name}.`);
    if (color && product.colors.length && !product.colors.includes(color)) throw new Error(`Colour ${color} is not available for ${product.name}.`);
    return { product, quantity, size, color };
  });
  const quantities = new Map();
  for (const item of normalized) quantities.set(item.product.id, (quantities.get(item.product.id) || 0) + item.quantity);
  for (const [id, quantity] of quantities) if (map.get(id).stock < quantity) throw new Error(`${map.get(id).name} has only ${map.get(id).stock} available.`);
  const subtotal = normalized.reduce((sum, item) => sum + Number(item.product.price_paise) * item.quantity, 0);
  const weightKg = Math.max(0.1, normalized.reduce((sum, item) => sum + Number(item.product.weight_grams) * item.quantity, 0) / 1000);
  const dimensions = normalized.reduce((d, item) => ({ length: Math.max(d.length, Number(item.product.length_cm)), width: Math.max(d.width, Number(item.product.width_cm)), height: d.height + Number(item.product.height_cm) * item.quantity }), { length: 1, width: 1, height: 0 });
  return { normalized, subtotal, weightKg, dimensions };
}
async function getQuote(items, address, cod, client = pool) {
  const cart = await cartSnapshot(items, client);
  if (cod && address.countryCode !== 'IN') throw new Error('Cash on delivery is available only for eligible Indian PIN codes.');
  if (address.countryCode !== 'IN' && cart.normalized.some(item=>!item.product.hsn_code && !process.env.DEFAULT_HSN_CODE)) throw new Error('Add an HSN code to each product before checking international delivery.');
  const quote = await quoteShipment({ address, weightKg: cart.weightKg, cod, declaredValue: cart.subtotal / 100, dimensions: cart.dimensions, hsnCodes: cart.normalized.map(item=>item.product.hsn_code).filter(Boolean), orderValues: cart.normalized.map(item=>(Number(item.product.price_paise)*item.quantity/100).toFixed(2)) });
  return { ...cart, quote: { ...quote, weightKg: cart.weightKg, dimensions: cart.dimensions } };
}
async function sendOrderEmail(order, subject, html) {
  if (!process.env.RESEND_API_KEY || !process.env.NOTIFICATION_FROM) return;
  try {
    await fetch('https://api.resend.com/emails', { method: 'POST', headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ from: process.env.NOTIFICATION_FROM, to: [order.customer_email], subject, html }) });
  } catch (error) { console.error('Order email failed:', error.message); }
}
async function createShipmentForOrder(orderId) {
  const orderResult = await pool.query('SELECT * FROM orders WHERE id=$1', [orderId]);
  if (!orderResult.rowCount) throw new Error('Order not found.');
  const order = orderResult.rows[0];
  if (order.payment_method === 'razorpay' && order.payment_status !== 'paid') throw new Error('Payment must be confirmed before dispatch.');
  if (order.status === 'cancelled' || order.status === 'delivered') throw new Error('This order cannot be dispatched in its current state.');
  const existingShipment=await pool.query('SELECT * FROM shipments WHERE order_id=$1',[orderId]);
  if(existingShipment.rows[0]?.awb_code)return existingShipment.rows[0];
  const itemsResult = await pool.query('SELECT oi.*,p.hsn_code FROM order_items oi LEFT JOIN products p ON p.id=oi.product_id WHERE oi.order_id=$1', [orderId]);
  const result = await createShipment(order, itemsResult.rows);
  const saved = await pool.query(`INSERT INTO shipments(order_id,provider_order_id,shipment_id,awb_code,courier_name,label_url,invoice_url,tracking_url,status,raw_status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pickup_requested',$9::jsonb)
    ON CONFLICT(order_id) DO UPDATE SET provider_order_id=EXCLUDED.provider_order_id,shipment_id=EXCLUDED.shipment_id,awb_code=EXCLUDED.awb_code,courier_name=EXCLUDED.courier_name,label_url=EXCLUDED.label_url,invoice_url=EXCLUDED.invoice_url,tracking_url=EXCLUDED.tracking_url,status=EXCLUDED.status,raw_status=EXCLUDED.raw_status,updated_at=now() RETURNING *`,
    [orderId,result.providerOrderId,result.shipmentId,result.awbCode,result.courierName,result.labelUrl,result.invoiceUrl,result.trackingUrl,JSON.stringify(result.raw)]);
  await pool.query("UPDATE orders SET status='shipped',updated_at=now() WHERE id=$1", [orderId]);
  await pool.query('INSERT INTO order_events(order_id,event,details) VALUES($1,$2,$3::jsonb)', [orderId,'shipment_booked',JSON.stringify({ awb: result.awbCode, courier: result.courierName })]);
  sendOrderEmail(order,`Zishan Studio order dispatched: ZS-${order.order_number}`,`<p>Your order has been handed to ${result.courierName||'the courier'}.</p><p>Tracking number: ${result.awbCode}</p>${result.trackingUrl?`<p><a href="${result.trackingUrl}">Track your parcel</a></p>`:''}`);
  return saved.rows[0];
}

app.post('/api/webhooks/razorpay', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) return res.status(503).send('Webhook is not configured.');
    const signature = req.headers['x-razorpay-signature'];
    const expected = crypto.createHmac('sha256', secret).update(req.body).digest('hex');
    if (!signature || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return res.status(401).send('Invalid signature.');
    const event = JSON.parse(req.body.toString('utf8'));
    if (event.event === 'payment.captured') {
      const payment = event.payload?.payment?.entity;
      if (payment?.order_id) await markPaymentPaid(payment.order_id, payment.id);
    }
    if (event.event === 'payment.failed') {
      const payment = event.payload?.payment?.entity;
      if (payment?.order_id) await pool.query("INSERT INTO order_events(order_id,event,details) SELECT id,'payment_attempt_failed',$2::jsonb FROM orders WHERE razorpay_order_id=$1",[payment.order_id,JSON.stringify({paymentId:payment.id,reason:payment.error_description||payment.error_reason||''})]);
    }
    res.json({ received: true });
  } catch (error) { console.error('Razorpay webhook:', error.message); res.status(400).send('Webhook processing failed.'); }
});
app.use(express.json({ limit: '1mb' }));

async function markPaymentPaid(razorpayOrderId, paymentId) {
  const client = await pool.connect();
  let refundAfterCapture=null;
  try {
    await client.query('BEGIN');
    const result = await client.query("SELECT * FROM orders WHERE razorpay_order_id=$1 FOR UPDATE", [razorpayOrderId]);
    if (!result.rowCount) throw new Error('Order not found.');
    const order = result.rows[0];
    if (!['paid','refunded'].includes(order.payment_status)) {
      await client.query("UPDATE orders SET payment_status='paid',status=CASE WHEN stock_released THEN 'cancelled' ELSE 'confirmed' END,razorpay_payment_id=$2,updated_at=now() WHERE id=$1", [order.id,paymentId]);
      await client.query("INSERT INTO order_events(order_id,event,details) VALUES($1,$2,$3::jsonb)", [order.id,order.stock_released?'payment_captured_after_stock_release':'payment_captured',JSON.stringify({ paymentId })]);
      if(order.stock_released)refundAfterCapture={id:order.id,amount:order.total_paise,paymentId};
    }
    await client.query('COMMIT');
    if(refundAfterCapture){
      try{if(!razorpay)throw new Error('Razorpay refund keys missing.');await razorpay.payments.refund(refundAfterCapture.paymentId,{amount:refundAfterCapture.amount,notes:{orderId:refundAfterCapture.id,reason:'Order stock reservation expired'}});await pool.query("UPDATE orders SET payment_status='refunded',updated_at=now() WHERE id=$1",[refundAfterCapture.id]);await pool.query("INSERT INTO order_events(order_id,event) VALUES($1,'automatic_refund_after_expired_reservation')",[refundAfterCapture.id]);}
      catch(error){console.error('Automatic refund after expired stock reservation failed:',error.message);}
    }
    return order;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
async function releaseFailedPayment(razorpayOrderId, userId = null) {
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const result=await client.query('SELECT * FROM orders WHERE razorpay_order_id=$1 FOR UPDATE',[razorpayOrderId]);
    if(!result.rowCount){await client.query('COMMIT');return null;}
    const order=result.rows[0];
    if(userId && order.user_id!==userId)throw new Error('Order not found.');
    if(order.payment_status!=='paid' && !order.stock_released){
      const lines=await client.query('SELECT product_id,quantity FROM order_items WHERE order_id=$1',[order.id]);
      for(const line of lines.rows)if(line.product_id)await client.query('UPDATE products SET stock=stock+$1,updated_at=now() WHERE id=$2',[line.quantity,line.product_id]);
      await client.query("UPDATE orders SET payment_status='failed',status='cancelled',stock_released=true,updated_at=now() WHERE id=$1",[order.id]);
      await client.query("INSERT INTO order_events(order_id,event) VALUES($1,'payment_failed')",[order.id]);
    }
    await client.query('COMMIT');return order;
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
async function releaseExpiredReservations(){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const expired=await client.query("SELECT * FROM orders WHERE stock_released=false AND reservation_expires_at < now() AND status='placed' AND payment_status IN ('pending','cod_due') LIMIT 50 FOR UPDATE SKIP LOCKED");
    for(const order of expired.rows){const lines=await client.query('SELECT product_id,quantity FROM order_items WHERE order_id=$1',[order.id]);for(const line of lines.rows)if(line.product_id)await client.query('UPDATE products SET stock=stock+$1,updated_at=now() WHERE id=$2',[line.quantity,line.product_id]);await client.query("UPDATE orders SET status='cancelled',payment_status=CASE WHEN payment_status='pending' THEN 'failed' ELSE payment_status END,stock_released=true,updated_at=now() WHERE id=$1",[order.id]);await client.query("INSERT INTO order_events(order_id,event) VALUES($1,'stock_reservation_expired')",[order.id]);}
    await client.query('COMMIT');
  }catch(error){await client.query('ROLLBACK');console.error('Stock reservation cleanup failed:',error.message);}finally{client.release();}
}

app.get('/api/health', async (_req, res) => {
  try { await pool.query('SELECT 1'); res.json({ status: 'ok', database: true, payments: Boolean(razorpay), shipping: Boolean(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD) }); }
  catch { res.status(503).json({ status: 'unavailable', database: false }); }
});

app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    const { name, email, phone, password } = req.body || {};
    if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '') || !phone?.trim() || String(password || '').length < 10) throw new Error('Enter your name, valid email and phone, and a password of at least 10 characters.');
    const hash = await bcrypt.hash(password, 12);
    const result = await pool.query('INSERT INTO users(name,email,phone,password_hash) VALUES($1,lower($2),$3,$4) RETURNING id,email,name,phone,role', [name.trim().slice(0,100),email.trim(),phone.trim().slice(0,25),hash]);
    setSession(res, result.rows[0]); res.status(201).json({ user: result.rows[0] });
  } catch (error) { fail(res, error, error.code === '23505' ? 409 : 400); }
});
app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const result = await pool.query('SELECT id,email,name,phone,role,password_hash FROM users WHERE email=lower($1)', [String(req.body?.email || '').trim()]);
    const user = result.rows[0];
    if (!user || !await bcrypt.compare(String(req.body?.password || ''), user.password_hash)) return res.status(401).json({ error: 'Email or password is incorrect.' });
    delete user.password_hash; setSession(res, user); res.json({ user });
  } catch (error) { fail(res, error, 500); }
});
app.post('/api/auth/logout', (_req, res) => { res.clearCookie(cookieName, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' }); res.json({ ok: true }); });
app.get('/api/auth/me', auth(false), (req, res) => res.json({ user: req.user || null }));

app.get('/api/products', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM products WHERE published=true AND stock>0 ORDER BY created_at DESC LIMIT 200');
    res.json({ products: result.rows.map(cleanProduct) });
  } catch (error) { fail(res, error, 500); }
});
app.get('/api/products/:slug', async (req, res) => {
  try { const result = await pool.query('SELECT * FROM products WHERE slug=$1 AND published=true', [req.params.slug]); if (!result.rowCount) return res.status(404).json({ error: 'Product not found.' }); res.json({ product: cleanProduct(result.rows[0]) }); }
  catch (error) { fail(res, error, 500); }
});

fs.mkdirSync(mediaDir, { recursive: true });
const upload = multer({ storage: multer.diskStorage({ destination: mediaDir, filename: (_req,file,cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`) }), limits: { fileSize: 8 * 1024 * 1024, files: 1 }, fileFilter: (_req,file,cb) => cb(null, ['image/jpeg','image/png','image/webp'].includes(file.mimetype)) });
app.post('/api/admin/upload', ...adminAuth, upload.single('image'), (req, res) => { if (!req.file) return res.status(400).json({ error: 'Upload a PNG, JPG or WebP image under 8 MB.' }); res.status(201).json({ url: `/media/${req.file.filename}` }); });
app.get('/api/admin/products', ...adminAuth, async (_req, res) => { try { const result = await pool.query('SELECT * FROM products ORDER BY created_at DESC'); res.json({ products: result.rows.map(cleanProduct) }); } catch (error) { fail(res,error,500); } });
app.post('/api/admin/products', ...adminAuth, async (req,res) => {
  try {
    const p=req.body||{}; if(!p.name?.trim() || !Number.isFinite(Number(p.price)) || Number(p.price)<0) throw new Error('Product name and a valid price are required.');
    const slug=`${slugify(p.name)}-${crypto.randomUUID().slice(0,8)}`;
    const result=await pool.query(`INSERT INTO products(name,slug,category,description,hsn_code,price_paise,image_url,sizes,colors,stock,weight_grams,length_cm,width_cm,height_cm,published)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`, [p.name.trim().slice(0,150),slug,String(p.category||'Custom design').slice(0,80),String(p.description||'').slice(0,5000),String(p.hsnCode||'').slice(0,20),Math.round(Number(p.price)*100),String(p.image||''),Array.isArray(p.sizes)?p.sizes.map(String).slice(0,30):[],Array.isArray(p.colors)?p.colors.map(String).slice(0,30):[],Math.max(0,Math.floor(Number(p.stock)||0)),Math.max(1,Math.floor(Number(p.weightGrams)||500)),Math.max(1,Number(p.length)||30),Math.max(1,Number(p.width)||25),Math.max(1,Number(p.height)||8),Boolean(p.published)]);
    res.status(201).json({product:cleanProduct(result.rows[0])});
  } catch(error){fail(res,error,error.code==='23505'?409:400);}
});
app.patch('/api/admin/products/:id', ...adminAuth, async (req,res) => {
  try {
    const p=req.body||{}; if(!p.name?.trim() || !Number.isFinite(Number(p.price)) || Number(p.price)<0) throw new Error('Product name and a valid price are required.');
    const result=await pool.query(`UPDATE products SET name=$2,category=$3,description=$4,hsn_code=$5,price_paise=$6,image_url=$7,sizes=$8,colors=$9,stock=$10,weight_grams=$11,length_cm=$12,width_cm=$13,height_cm=$14,published=$15,updated_at=now() WHERE id=$1 RETURNING *`,[req.params.id,p.name.trim().slice(0,150),String(p.category||'Custom design').slice(0,80),String(p.description||'').slice(0,5000),String(p.hsnCode||'').slice(0,20),Math.round(Number(p.price)*100),String(p.image||''),Array.isArray(p.sizes)?p.sizes.map(String).slice(0,30):[],Array.isArray(p.colors)?p.colors.map(String).slice(0,30):[],Math.max(0,Math.floor(Number(p.stock)||0)),Math.max(1,Math.floor(Number(p.weightGrams)||500)),Math.max(1,Number(p.length)||30),Math.max(1,Number(p.width)||25),Math.max(1,Number(p.height)||8),Boolean(p.published)]);
    if(!result.rowCount) return res.status(404).json({error:'Product not found.'}); res.json({product:cleanProduct(result.rows[0])});
  } catch(error){fail(res,error,400);}
});
app.delete('/api/admin/products/:id', ...adminAuth, async (req,res) => { try { const result=await pool.query('UPDATE products SET published=false,updated_at=now() WHERE id=$1 RETURNING id',[req.params.id]); if(!result.rowCount)return res.status(404).json({error:'Product not found.'}); res.json({ok:true}); } catch(error){fail(res,error,500);} });

app.post('/api/shipping/quote', async (req,res) => {
  try { const address=addressCheck(req.body?.address); const cod=Boolean(req.body?.cod); const quote=await getQuote(req.body?.items,address,cod); res.json({subtotal:quote.subtotal/100,shipping:quote.quote.amount/100,total:(quote.subtotal+quote.quote.amount)/100,currency:'INR',courier:quote.quote.courier,estimatedDelivery:quote.quote.etd,international:quote.quote.international,weightKg:quote.weightKg}); }
  catch(error){fail(res,error,503);}
});
app.get('/api/shipping/countries', async (_req,res) => {
  try { res.json({countries:await listCountries()}); }
  catch(error){fail(res,error,503);}
});
app.post('/api/orders', auth(), async (req,res) => {
  const client=await pool.connect();
  try {
    const address=addressCheck(req.body?.address); const cod=req.body?.paymentMethod==='cod';
    if(!cod&&!razorpay) throw new Error('Online payment is not configured yet.');
    await client.query('BEGIN');
    const cart=await getQuote(req.body?.items,address,cod,client);
    const total=cart.subtotal+cart.quote.amount;
    const inserted=await client.query(`INSERT INTO orders(user_id,customer_name,customer_email,customer_phone,shipping_address,payment_method,payment_status,subtotal_paise,shipping_paise,total_paise,currency,shipping_quote,reservation_expires_at)
      VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,'INR',$11::jsonb,now()+CASE WHEN $6='cod' THEN interval '48 hours' ELSE interval '30 minutes' END) RETURNING *`, [req.user.id,req.user.name,req.user.email,req.user.phone,JSON.stringify(address),cod?'cod':'razorpay',cod?'cod_due':'pending',cart.subtotal,cart.quote.amount,total,JSON.stringify({courier:cart.quote.courier,etd:cart.quote.etd,international:cart.quote.international,weightKg:cart.weightKg,dimensions:cart.dimensions,courierId:cart.quote.courierId})]);
    const order=inserted.rows[0];
    for(const line of cart.normalized){
      const stock=await client.query('UPDATE products SET stock=stock-$1,updated_at=now() WHERE id=$2 AND stock >= $1 RETURNING id',[line.quantity,line.product.id]); if(!stock.rowCount)throw new Error(`${line.product.name} just went out of stock.`);
      await client.query('INSERT INTO order_items(order_id,product_id,product_name,hsn_code,image_url,size,color,quantity,unit_price_paise) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[order.id,line.product.id,line.product.name,line.product.hsn_code,line.product.image_url,line.size,line.color,line.quantity,line.product.price_paise]);
    }
    let payment=null;
    if(!cod){payment=await razorpay.orders.create({amount:total,currency:'INR',receipt:`zs-${order.order_number}`,notes:{orderId:order.id}}); await client.query('UPDATE orders SET razorpay_order_id=$2 WHERE id=$1',[order.id,payment.id]);}
    await client.query("INSERT INTO order_events(order_id,event,details) VALUES($1,'order_placed',$2::jsonb)",[order.id,JSON.stringify({paymentMethod:cod?'cod':'razorpay'})]);
    await client.query('COMMIT');
    if(cod) sendOrderEmail(order,'Zishan Studio order received',`<p>Your COD order ZS-${order.order_number} has been received. The studio will confirm it shortly.</p>`);
    res.status(201).json({orderId:order.id,orderNumber:`ZS-${order.order_number}`,paymentMethod:cod?'cod':'razorpay',payment:payment?{keyId:process.env.RAZORPAY_KEY_ID,orderId:payment.id,amount:payment.amount,currency:payment.currency}:null,total:total/100});
  } catch(error){await client.query('ROLLBACK').catch(()=>{}); fail(res,error,error.message?.includes('configured')?503:400);}
  finally{client.release();}
});
app.post('/api/payments/verify', auth(), async (req,res) => {
  try {
    const {orderId,paymentId,signature}=req.body||{};
    if(!orderId||!paymentId||!signature) throw new Error('Payment confirmation details are missing.');
    const orderResult=await pool.query('SELECT * FROM orders WHERE razorpay_order_id=$1 AND user_id=$2',[orderId,req.user.id]);
    if(!orderResult.rowCount) return res.status(404).json({error:'Order not found.'});
    const expected=crypto.createHmac('sha256',process.env.RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
    if(!crypto.timingSafeEqual(Buffer.from(signature),Buffer.from(expected))) return res.status(400).json({error:'Payment signature is invalid.'});
    const order=await markPaymentPaid(orderId,paymentId);
    sendOrderEmail(order,'Zishan Studio order confirmed',`<p>Thank you for your order. Your order number is ZS-${order.order_number}.</p>`);
    res.json({ok:true,orderId:order.id,orderNumber:`ZS-${order.order_number}`});
  } catch(error){fail(res,error,400);}
});
app.post('/api/orders/:id/payment-cancelled', auth(), async (req,res) => {
  try { const order=await pool.query('SELECT razorpay_order_id FROM orders WHERE id=$1 AND user_id=$2',[req.params.id,req.user.id]);if(!order.rowCount||!order.rows[0].razorpay_order_id)return res.status(404).json({error:'Pending payment order not found.'});await releaseFailedPayment(order.rows[0].razorpay_order_id,req.user.id);res.json({ok:true}); }
  catch(error){fail(res,error,400);}
});

app.get('/api/orders/mine', auth(), async (req,res) => {
  try { const result=await pool.query(`SELECT o.*,s.awb_code,s.courier_name,s.tracking_url,s.label_url,s.status AS shipment_status FROM orders o LEFT JOIN shipments s ON s.order_id=o.id WHERE o.user_id=$1 ORDER BY o.created_at DESC`,[req.user.id]); res.json({orders:result.rows}); }
  catch(error){fail(res,error,500);}
});
app.post('/api/orders/:id/track', auth(), async (req,res) => {
  try {
    const shipment=await pool.query('SELECT s.awb_code FROM shipments s JOIN orders o ON o.id=s.order_id WHERE s.order_id=$1 AND (o.user_id=$2 OR $3=\'admin\')',[req.params.id,req.user.id,req.user.role]);
    if(!shipment.rowCount||!shipment.rows[0].awb_code)return res.status(404).json({error:'Tracking is not available for this order yet.'});
    const tracking=await trackShipment(shipment.rows[0].awb_code);const track=tracking.tracking_data?.shipment_track?.[0]||tracking.tracking_data?.track_url||tracking;
    const status=track.current_status||track.shipment_status||track.status||'';
    await pool.query('UPDATE shipments SET status=COALESCE(NULLIF($2,\'\'),status),raw_status=$3::jsonb,updated_at=now() WHERE order_id=$1',[req.params.id,String(status).slice(0,80),JSON.stringify(tracking)]);
    if(status){const normalized=String(status).toLowerCase();const mapped=normalized.includes('deliver')?'delivered':normalized.includes('return')?'returned':'shipped';await pool.query('UPDATE orders SET status=$2,updated_at=now() WHERE id=$1',[req.params.id,mapped]);}
    res.json({tracking,status});
  }catch(error){fail(res,error,502);}
});
app.get('/api/orders/:id', auth(), async (req,res) => {
  try {
    const result=await pool.query(`SELECT o.*,s.awb_code,s.courier_name,s.tracking_url,s.label_url,s.invoice_url,s.status AS shipment_status FROM orders o LEFT JOIN shipments s ON s.order_id=o.id WHERE o.id=$1 AND (o.user_id=$2 OR $3='admin')`,[req.params.id,req.user.id,req.user.role]);
    if(!result.rowCount)return res.status(404).json({error:'Order not found.'});
    const items=await pool.query('SELECT product_name,image_url,size,color,quantity,unit_price_paise FROM order_items WHERE order_id=$1',[req.params.id]);
    const events=await pool.query('SELECT event,details,created_at FROM order_events WHERE order_id=$1 ORDER BY created_at',[req.params.id]);
    res.json({order:result.rows[0],items:items.rows,events:events.rows});
  }catch(error){fail(res,error,500);}
});
app.post('/api/orders/:id/returns', auth(), async (req,res) => {
  try {
    const order=await pool.query("SELECT id,status FROM orders WHERE id=$1 AND user_id=$2 AND status='delivered'",[req.params.id,req.user.id]);
    if(!order.rowCount)return res.status(404).json({error:'This order is not eligible for a return request.'});
    const reason=String(req.body?.reason||'').trim(); if(!reason)throw new Error('Enter a reason for the return or exchange request.');
    const result=await pool.query('INSERT INTO return_requests(order_id,user_id,reason,notes) VALUES($1,$2,$3,$4) RETURNING *',[req.params.id,req.user.id,reason.slice(0,250),String(req.body?.notes||'').slice(0,2000)]);
    await pool.query("UPDATE orders SET status='return_requested',updated_at=now() WHERE id=$1",[req.params.id]);
    res.status(201).json({request:result.rows[0]});
  }catch(error){fail(res,error,400);}
});

app.get('/api/admin/orders', ...adminAuth, async (req,res) => {
  try { const result=await pool.query(`SELECT o.*,s.awb_code,s.courier_name,s.tracking_url,s.label_url,s.invoice_url,s.status AS shipment_status FROM orders o LEFT JOIN shipments s ON s.order_id=o.id ORDER BY o.created_at DESC LIMIT 300`); res.json({orders:result.rows}); }
  catch(error){fail(res,error,500);}
});
app.get('/api/admin/customers', ...adminAuth, async (_req,res) => {
  try { const result=await pool.query(`SELECT u.id,u.name,u.email,u.phone,u.created_at,COUNT(o.id)::integer AS order_count,MAX(o.created_at) AS last_order FROM users u LEFT JOIN orders o ON o.user_id=u.id WHERE u.role='customer' GROUP BY u.id ORDER BY MAX(o.created_at) DESC NULLS LAST,u.created_at DESC`);res.json({customers:result.rows}); }
  catch(error){fail(res,error,500);}
});
app.patch('/api/admin/orders/:id/status', ...adminAuth, async (req,res) => {
  try {
    const allowed=['confirmed','processing','cancelled','delivered']; const status=String(req.body?.status||''); if(!allowed.includes(status))throw new Error('Unsupported order status.');
    const client=await pool.connect();let order;
    try{await client.query('BEGIN');const current=await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE',[req.params.id]);if(!current.rowCount)throw new Error('Order not found.');order=current.rows[0];
      if(status==='cancelled'){
        if(order.payment_status==='paid')throw new Error('A paid order must be refunded through its return request before cancellation.');
        if(['shipped','delivered'].includes(order.status))throw new Error('A shipped order cannot be cancelled here.');
        if(!order.stock_released){const lines=await client.query('SELECT product_id,quantity FROM order_items WHERE order_id=$1',[order.id]);for(const line of lines.rows)if(line.product_id)await client.query('UPDATE products SET stock=stock+$1,updated_at=now() WHERE id=$2',[line.quantity,line.product_id]);}
      }
      const result=await client.query('UPDATE orders SET status=$2,stock_released=stock_released OR $3,updated_at=now() WHERE id=$1 RETURNING *',[req.params.id,status,status==='cancelled']);
      await client.query('INSERT INTO order_events(order_id,event,details) VALUES($1,$2,$3::jsonb)',[req.params.id,`status_${status}`,JSON.stringify({by:req.user.id})]);await client.query('COMMIT');order=result.rows[0];
    }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
    if(['processing','delivered','cancelled'].includes(status))sendOrderEmail(order,`Zishan Studio order update: ${status}`,`<p>Your order ZS-${order.order_number} is now ${status}.</p>`);res.json({order});
  }catch(error){fail(res,error,400);}
});
app.post('/api/admin/orders/:id/ship', ...adminAuth, async (req,res) => {
  try { const shipment=await createShipmentForOrder(req.params.id); res.json({shipment}); }
  catch(error){fail(res,error,502);}
});
app.post('/api/admin/orders/:id/track', ...adminAuth, async (req,res) => {
  try {
    const result=await pool.query('SELECT awb_code FROM shipments WHERE order_id=$1',[req.params.id]); if(!result.rowCount||!result.rows[0].awb_code)throw new Error('No tracking number is available yet.');
    const tracking=await trackShipment(result.rows[0].awb_code); await pool.query('UPDATE shipments SET raw_status=$2::jsonb,updated_at=now() WHERE order_id=$1',[req.params.id,JSON.stringify(tracking)]); res.json({tracking});
  }catch(error){fail(res,error,502);}
});
app.get('/api/admin/returns', ...adminAuth, async (_req,res) => { try { const result=await pool.query('SELECT r.*,o.order_number,o.customer_name,o.customer_email FROM return_requests r JOIN orders o ON o.id=r.order_id ORDER BY r.created_at DESC'); res.json({returns:result.rows}); }catch(error){fail(res,error,500);} });
app.patch('/api/admin/returns/:id', ...adminAuth, async (req,res) => {
  try {
    const status=String(req.body?.status||''); if(!['approved','rejected','received','refunded','exchanged'].includes(status))throw new Error('Unsupported return status.');
    const detail=await pool.query('SELECT r.order_id,r.status AS return_status,o.* FROM return_requests r JOIN orders o ON o.id=r.order_id WHERE r.id=$1',[req.params.id]);if(!detail.rowCount)throw new Error('Return request not found.');const order=detail.rows[0];
    if(status==='refunded'){
      if(order.payment_method!=='razorpay'||order.payment_status!=='paid'||!order.razorpay_payment_id)throw new Error('Automatic refunds are available only for paid Razorpay orders. COD refunds need to be issued manually.');
      if(!razorpay)throw new Error('Razorpay refund credentials are not configured.');
      if(order.payment_status!=='refunded')await razorpay.payments.refund(order.razorpay_payment_id,{amount:order.total_paise,notes:{orderId:order.id,returnRequest:req.params.id}});
    }
    const client=await pool.connect();try{await client.query('BEGIN');await client.query('UPDATE return_requests SET status=$2,updated_at=now() WHERE id=$1',[req.params.id,status]);const orderStatus=status==='refunded'?'refunded':status==='exchanged'?'returned':status==='rejected'?'delivered':'return_requested';await client.query('UPDATE orders SET status=$2,payment_status=CASE WHEN $3 THEN \'refunded\' ELSE payment_status END,updated_at=now() WHERE id=$1',[order.order_id,orderStatus,status==='refunded']);await client.query('INSERT INTO order_events(order_id,event,details) VALUES($1,$2,$3::jsonb)',[order.order_id,`return_${status}`,JSON.stringify({requestId:req.params.id})]);await client.query('COMMIT');}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}res.json({ok:true});
  }catch(error){fail(res,error,400);}
});

const shiprocketHookToken=process.env.SHIPROCKET_WEBHOOK_TOKEN;
app.post('/api/webhooks/shiprocket', async (req,res) => {
  try {
    if(!shiprocketHookToken || req.headers['x-api-key']!==shiprocketHookToken)return res.status(401).json({error:'Invalid webhook token.'});
    const body=req.body||{}; const awb=body.awb || body.awb_code || body.awb_number;
    const state=body.current_status || body.status || body.shipment_status;
    if(awb && state){
      const result=await pool.query('UPDATE shipments SET status=$2,raw_status=$3::jsonb,updated_at=now() WHERE awb_code=$1 RETURNING order_id',[String(awb),String(state).slice(0,80),JSON.stringify(body)]);
      if(result.rowCount){const status=String(state).toLowerCase();const mapped=status.includes('deliver')?'delivered':status.includes('return')?'returned':status.includes('cancel')?'cancelled':'shipped';await pool.query('UPDATE orders SET status=$2,updated_at=now() WHERE id=$1',[result.rows[0].order_id,mapped]);await pool.query('INSERT INTO order_events(order_id,event,details) VALUES($1,$2,$3::jsonb)',[result.rows[0].order_id,'shipment_update',JSON.stringify({status:state})]);const order=await pool.query('SELECT * FROM orders WHERE id=$1',[result.rows[0].order_id]);if(order.rowCount)sendOrderEmail(order.rows[0],`Zishan Studio delivery update: ${state}`,`<p>Shipment update for order ZS-${order.rows[0].order_number}: ${state}.</p>`);}
    }
    res.json({ok:true});
  }catch(error){fail(res,error,400);}
});

app.use((error,_req,res,_next)=>{ console.error(error); if(error instanceof multer.MulterError)return res.status(400).json({error:'Image upload was too large or invalid.'}); res.status(500).json({error:'The request could not be completed.'}); });

async function bootstrapAdmin() {
  const email=process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase(); const password=process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if(!email || !password)return;
  if(password.length<14)throw new Error('BOOTSTRAP_ADMIN_PASSWORD must be at least 14 characters.');
  const phone=process.env.STUDIO_PHONE||'+918427901916'; const hash=await bcrypt.hash(password,12);
  const existing=await pool.query('SELECT id,role FROM users WHERE email=$1',[email]);
  if(existing.rowCount){
    if(existing.rows[0].role!=='admin')throw new Error('BOOTSTRAP_ADMIN_EMAIL belongs to a customer account.');
    await pool.query('UPDATE users SET password_hash=$1,name=$2,phone=$3 WHERE id=$4',[hash,'Zishan Studio Admin',phone,existing.rows[0].id]);
    return;
  }
  const admins=await pool.query("SELECT id FROM users WHERE role='admin'");
  if(admins.rowCount===1){
    await pool.query('UPDATE users SET email=$1,password_hash=$2,name=$3,phone=$4 WHERE id=$5',[email,hash,'Zishan Studio Admin',phone,admins.rows[0].id]);
    console.log('Existing administrator synchronized with server bootstrap settings.');
    return;
  }
  if(admins.rowCount>1)throw new Error('Multiple admin accounts exist. Match BOOTSTRAP_ADMIN_EMAIL to one existing admin.');
  await pool.query("INSERT INTO users(email,name,phone,password_hash,role) VALUES($1,$2,$3,$4,'admin')",[email,'Zishan Studio Admin',phone,hash]);
  console.log('Initial admin account created from server environment.');
}
async function initializeApi() {
  await pool.query('SELECT 1');
  await bootstrapAdmin();
}
async function start() {
  await initializeApi();
  await releaseExpiredReservations();
  setInterval(releaseExpiredReservations,60*1000).unref();
  app.listen(port,()=>console.log(`Commerce API listening on http://localhost:${port}`));
}
export default app;
if(!process.env.VERCEL)start().catch(error=>{console.error('Commerce API could not start:',error.message);process.exit(1);});
