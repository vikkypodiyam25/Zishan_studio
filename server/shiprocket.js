const API = 'https://apiv2.shiprocket.in/v1/external';
let cachedToken = '';
let tokenExpiry = 0;

async function token() {
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;
  const { SHIPROCKET_EMAIL, SHIPROCKET_PASSWORD } = process.env;
  if (!SHIPROCKET_EMAIL || !SHIPROCKET_PASSWORD) throw new Error('Shiprocket credentials are not configured.');
  const response = await fetch(`${API}/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: SHIPROCKET_EMAIL, password: SHIPROCKET_PASSWORD })
  });
  const data = await response.json();
  if (!response.ok || !data.token) throw new Error(data.message || 'Shiprocket authentication failed.');
  cachedToken = data.token;
  tokenExpiry = Date.now() + 8 * 24 * 60 * 60 * 1000;
  return cachedToken;
}

async function call(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json', ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.status === 0 || (typeof data.status === 'number' && data.status >= 400)) {
    throw new Error(data.message || `Shiprocket request failed (${response.status}).`);
  }
  return data;
}

export async function quoteShipment({ address, weightKg, cod, declaredValue, dimensions, hsnCodes = [], orderValues = [] }) {
  const pickup = process.env.SHIPROCKET_PICKUP_POSTCODE;
  if (!pickup) throw new Error('Shiprocket pickup postcode is not configured.');
  const international = (address.countryCode || '').toUpperCase() !== 'IN';
  const params = new URLSearchParams({
    pickup_postcode: pickup,
    weight: String(Math.max(0.1, weightKg)),
    cod: international ? '0' : (cod ? '1' : '0'),
    length: String(dimensions.length),
    breadth: String(dimensions.width),
    height: String(dimensions.height)
  });
  if (international) {
    params.set('delivery_country', address.countryCode || address.country);
    if (address.postalCode) params.set('delivery_postcode', address.postalCode);
    params.set('currency', 'INR');
    if (hsnCodes.length && hsnCodes.length === orderValues.length) {
      params.set('hsn_codes', hsnCodes.join(','));
      params.set('order_values', orderValues.join(','));
    }
    const result = await call(`/international/courier/serviceability?${params}`);
    const list = result.data?.available_courier_companies || result.data || [];
    const options = Array.isArray(list) ? list : [];
    if (!options.length) throw new Error(result.message || 'No international courier is serviceable for this destination.');
    const rated = options.filter(x => Number(x.rate || x.rates) > 0).sort((a, b) => Number(a.rate || a.rates) - Number(b.rate || b.rates));
    if (!rated.length) throw new Error('The courier did not return a payable international rate. Contact the studio for a shipping quote.');
    const cheapest = rated[0];
    return { international: true, currency: 'INR', amount: Math.round(Number(cheapest.rate || cheapest.rates) * 100), courier: cheapest.courier_name || '', etd: cheapest.etd || '', courierId: cheapest.courier_company_id || cheapest.id, raw: cheapest };
  }
  params.set('delivery_postcode', address.postalCode);
  params.set('declared_value', String(declaredValue));
  const result = await call(`/courier/serviceability/?${params}`);
  const options = result.data?.available_courier_companies || [];
  const serviceable = options.filter(x => Number(x.rate) > 0 && (!cod || Number(x.cod) === 1));
  if (!serviceable.length) throw new Error(cod ? 'COD is not serviceable at this postcode.' : 'No courier is serviceable for this postcode.');
  const recommendedId = result.data?.recommended_courier_company_id || result.data?.shiprocket_recommended_courier_id;
  const chosen = serviceable.find(x => Number(x.courier_company_id) === Number(recommendedId)) || serviceable.sort((a, b) => Number(a.rate) - Number(b.rate))[0];
  return { international: false, currency: 'INR', amount: Math.round(Number(chosen.rate || 0) * 100), courier: chosen.courier_name || '', etd: chosen.etd || '', courierId: chosen.courier_company_id, raw: chosen };
}

export async function createShipment(order, items) {
  const address = order.shipping_address;
  const international = address.countryCode !== 'IN';
  const pickupLocation = process.env.SHIPROCKET_PICKUP_LOCATION || 'Primary';
  const lineItems = items.map(item => ({
    name: item.product_name,
    sku: item.product_id,
    units: item.quantity,
    selling_price: (item.unit_price_paise / 100).toFixed(2),
    discount: '',
    tax: '',
    hsn: item.hsn_code || process.env.DEFAULT_HSN_CODE || ''
  }));
  if (international && lineItems.some(item => !item.hsn)) throw new Error('Add an HSN code to every product before booking international shipping.');
  const payload = {
    order_id: `ZS-${order.order_number}`,
    order_date: new Date(order.created_at).toISOString().slice(0, 16).replace('T', ' '),
    pickup_location: pickupLocation,
    comment: 'Zishan Studio online order',
    billing_customer_name: order.customer_name,
    billing_last_name: '',
    billing_address: address.line1,
    billing_address_2: address.line2 || '',
    billing_city: address.city,
    billing_pincode: address.postalCode || '',
    billing_state: address.state,
    billing_country: address.country,
    billing_email: order.customer_email,
    billing_phone: order.customer_phone,
    shipping_customer_name: order.customer_name,
    shipping_address: address.line1,
    shipping_address_2: address.line2 || '',
    shipping_city: address.city,
    shipping_state: address.state,
    shipping_country: address.country,
    shipping_country_iso: address.countryCode,
    shipping_pincode: address.postalCode || '',
    shipping_email: order.customer_email,
    shipping_phone: order.customer_phone,
    shipping_is_billing: true,
    order_items: lineItems,
    payment_method: order.payment_method === 'cod' ? 'COD' : 'Prepaid',
    sub_total: (order.subtotal_paise / 100).toFixed(2),
    currency: 'INR',
    shipping_charges: (order.shipping_paise / 100).toFixed(2),
    weight: order.shipping_quote.weightKg,
    length: order.shipping_quote.dimensions.length,
    breadth: order.shipping_quote.dimensions.width,
    height: order.shipping_quote.dimensions.height,
    ...(international ? { shipping_country_iso: address.countryCode, purpose_of_shipment: 2, channel_invoice_date: new Date().toISOString().slice(0, 10) } : {})
  };
  const endpoint = international ? '/international/orders/create/adhoc' : '/orders/create/adhoc';
  const result = await call(endpoint, { method: 'POST', body: JSON.stringify(payload) });
  const shipOrderId = result.order_id || result.data?.order_id;
  const shipmentId = result.shipment_id || result.data?.shipment_id;
  if (!shipOrderId || !shipmentId) throw new Error(result.message || 'Shiprocket did not return an order and shipment id.');
  const awbPath = international ? '/international/courier/assign/awb' : '/courier/assign/awb';
  const awb = await call(awbPath, { method: 'POST', body: JSON.stringify({ shipment_id: shipmentId, courier_id: order.shipping_quote.courierId }) });
  const awbCode = awb.response?.data?.awb_code || awb.awb_code || '';
  if (awb.awb_assign_status === 0 || !awbCode) throw new Error(awb.error || awb.message || 'Shiprocket could not assign an AWB. Check account KYC, courier serviceability and wallet balance.');
  await call('/courier/generate/pickup', { method: 'POST', body: JSON.stringify({ shipment_id: [shipmentId] }) });
  const doc = await call('/courier/generate/label', { method: 'POST', body: JSON.stringify({ shipment_id: [shipmentId] }) }).catch(() => ({}));
  const invoice = await call('/orders/print/invoice', { method: 'POST', body: JSON.stringify({ ids: [shipOrderId] }) }).catch(() => ({}));
  return {
    providerOrderId: String(shipOrderId), shipmentId: String(shipmentId), awbCode,
    courierName: awb.response?.data?.courier_name || awb.courier_name || order.shipping_quote.courier || '',
    trackingUrl: awb.response?.data?.tracking_url || '',
    labelUrl: doc.label_url || doc.label_created || doc.response?.label_url || '',
    invoiceUrl: invoice.invoice_url || invoice.response?.invoice_url || '',
    raw: { order: result, awb, pickupBooked: Boolean(awbCode), label: doc, invoice }
  };
}

export async function trackShipment(awbCode) {
  return call(`/courier/track/awb/${encodeURIComponent(awbCode)}`);
}

export async function listCountries() {
  const result = await call('/countries');
  return (result.data || []).filter(country => Number(country.status ?? 1) === 1).map(country => ({ name: country.name, code: country.iso_code_2, postcodeRequired: Number(country.postcode_required) === 1 }));
}
