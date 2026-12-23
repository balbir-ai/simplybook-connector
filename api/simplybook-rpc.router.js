const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const {
    createStripeCheckoutSession,
    constructStripeWebhookEvent,
    createPayPalOrder,
    capturePayPalOrder,
    verifyPayPalWebhook
} = require('./payments');

const router = express.Router();

const SIMPLYBOOK_URL = 'https://user-api.simplybook.me';
const COMPANY_LOGIN = process.env.SIMPLYBOOK_COMPANY_LOGIN;
const API_KEY = process.env.SIMPLYBOOK_API_KEY;
const SECRET_KEY = process.env.SIMPLYBOOK_API_SECRET;

const BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://mh-consultation-booking-olive.vercel.app').replace(/\/$/, '');
const BOOKING_SUCCESS_URL = process.env.BOOKING_SUCCESS_URL || 'https://maharishi-ayurveda-de.myshopify.com/pages/booking-success';
const BOOKING_CANCEL_URL = process.env.BOOKING_CANCEL_URL || 'https://maharishi-ayurveda-de.myshopify.com/pages/booking-cancel';

const processedPayments = new Set();

router.get('/payment-methods-check', (req, res) => {
    const stripeKey = process.env.STRIPE_SECRET_KEY || '';
    const paypalId = process.env.PAYPAL_CLIENT_ID || '';
    const paypalSecret = process.env.PAYPAL_CLIENT_SECRET || '';

    return res.json({
        success: true,
        providers: {
            stripe: {
                configured: Boolean(stripeKey),
                mode: stripeKey.startsWith('sk_live_') ? 'live' : 'test'
            },
            paypal: {
                configured: Boolean(paypalId && paypalSecret),
                mode: process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox'
            }
        }
    });
});

const throwIfRpcError = (data, label) =>
    data.error
        ? (() => { throw new Error(`${label}: ${data.error.message}`); })()
        : data.result;

async function callSimplyBook(method, params = [], optional = false) {
    try {
        const loginResponse = await axios.post(`${SIMPLYBOOK_URL}/login`, {
            jsonrpc: '2.0',
            method: 'getToken',
            params: [COMPANY_LOGIN, API_KEY],
            id: 1
        });

        const token = throwIfRpcError(loginResponse.data, 'Login Error');

        const response = await axios.post(SIMPLYBOOK_URL, {
            jsonrpc: '2.0',
            method: method,
            params: params,
            id: new Date().getTime()
        }, {
            headers: {
                'X-Company-Login': COMPANY_LOGIN,
                'X-Token': token
            }
        });

        return throwIfRpcError(response.data, `API Error [${method}]`);
    } catch (error) {
        const logFn = optional ? console.warn : console.error;
        logFn(`SimplyBook Call Failed: ${error.message}`);
        throw error;
    }
}

const countryHash = 'af52b1079ef44e95cda69a8e74506899';

const parseAdditionalFields = (raw) =>
    typeof raw === 'string'
        ? (() => {
            try { return JSON.parse(raw); }
            catch (e) { console.error('Failed to parse additionalFields:', e); return {}; }
        })()
        : (raw ?? {});

const resolveCountryField = (fields) => {
    const { '76': legacyCountry, ...restFields } = fields;
    return {
        ...restFields,
        [countryHash]: fields[countryHash] ?? legacyCountry ?? 'Others'
    };
};

async function confirmSimplyBookBooking(metadata, paymentKey) {
    const { booking_id, booking_hash, client_email } = metadata || {};
    if (!booking_id || !booking_hash) {
        throw new Error('Missing booking_id or booking_hash in payment metadata');
    }

    if (paymentKey && processedPayments.has(paymentKey)) {
        console.log(`[Payment] ${paymentKey} already processed — skipping duplicate.`);
        return false;
    }

    console.log(`[Payment] Confirming booking ${booking_id} (client: ${client_email || 'unknown'})`);
    const sign = crypto
        .createHash('md5')
        .update(String(booking_id) + String(booking_hash) + String(SECRET_KEY || ''))
        .digest('hex');

    await callSimplyBook('confirmBooking', [booking_id, sign]);
    if (paymentKey) {
        processedPayments.add(paymentKey);
    }
    console.log(`[Payment] Booking ${booking_id} confirmed.`);
    return true;
}

function parsePayPalCustomId(customId) {
    if (!customId) return null;
    try {
        return JSON.parse(customId);
    } catch (err) {
        console.warn('[PayPal] Failed to parse custom_id JSON:', err.message);
        return null;
    }
}

router.post('/book', async (req, res) => {
    try {
        let {
            eventId,
            serviceTitle,
            servicePrice,
            unitId,
            date,
            time,
            clientData,
            additionalFields,
            couponCode,
            paymentProvider = 'stripe'
        } = req.body;

        const provider = String(paymentProvider).toLowerCase().trim();
        if (provider !== 'stripe' && provider !== 'paypal') {
            return res.status(400).json({
                success: false,
                error: 'Unsupported paymentProvider. Use "stripe" or "paypal".'
            });
        }

        couponCode = typeof couponCode === 'string' ? couponCode.trim() : '';
        if (couponCode) {
            return res.status(422).json({
                success: false,
                error: 'Coupon checkout is not yet enabled. No booking or payment was created.'
            });
        }

        additionalFields = resolveCountryField(parseAdditionalFields(additionalFields));

        const bookingResult = await callSimplyBook('book', [
            eventId,
            unitId,
            date,
            time,
            clientData,
            additionalFields,
            1
        ]);

        const displayTitle = serviceTitle || 'Consultation';
        const bookingRef = bookingResult.code || bookingResult.id || 'Ref';

        const rawPrice = String(servicePrice || '').replace(/[^0-9.]/g, '').trim();
        const parsedPrice = parseFloat(rawPrice);
        if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
            return res.status(400).json({ success: false, error: 'Invalid service price' });
        }
        const paymentAmount = parsedPrice.toFixed(2);

        const payment = provider === 'paypal'
            ? await createPayPalOrder({
                amountValue: paymentAmount,
                title: displayTitle,
                bookingRef,
                clientName: clientData?.name,
                clientEmail: clientData?.email,
                bookingId: bookingResult.id,
                bookingHash: bookingResult.hash,
                returnUrl: `${BASE_URL}/api/paypal/capture`,
                cancelUrl: BOOKING_CANCEL_URL
            })
            : await createStripeCheckoutSession({
                amountValue: paymentAmount,
                title: displayTitle,
                bookingRef,
                clientName: clientData?.name,
                clientEmail: clientData?.email,
                bookingId: bookingResult.id,
                bookingHash: bookingResult.hash,
                successUrl: `${BOOKING_SUCCESS_URL}?session_id={CHECKOUT_SESSION_ID}`,
                cancelUrl: BOOKING_CANCEL_URL
            });

        return res.json({
            success: true,
            ...payment
        });
    } catch (error) {
        console.error('Booking Error:', error.message);
        return res.status(500).json({ success: false, error: error.message });
    }
});

async function handlePayPalCapture(req, res) {
    try {
        const orderId = req.query.token || req.query.orderId || req.body?.orderId;
        if (!orderId) {
            return res.status(400).json({ success: false, error: 'Missing PayPal orderId/token' });
        }

        const captureData = await capturePayPalOrder(orderId);
        if (captureData.status !== 'COMPLETED') {
            return res.status(400).json({
                success: false,
                error: `PayPal order not completed (status: ${captureData.status})`
            });
        }

        const unit = captureData.purchase_units?.[0];
        const capture = unit?.payments?.captures?.[0];
        const customId = capture?.custom_id || unit?.custom_id;
        const metadata = parsePayPalCustomId(customId);

        if (metadata) {
            await confirmSimplyBookBooking(metadata, `paypal:${capture?.id || orderId}`);
        }

        if (req.method === 'GET') {
            return res.redirect(`${BOOKING_SUCCESS_URL}?paypal_order_id=${encodeURIComponent(orderId)}`);
        }

        return res.json({
            success: true,
            status: captureData.status,
            orderId,
            bookingId: metadata?.booking_id || null
        });
    } catch (error) {
        console.error('[PayPal] Capture error:', error.response?.data || error.message);
        return res.status(500).json({ success: false, error: error.message });
    }
}

router.get('/paypal/capture', handlePayPalCapture);
router.post('/paypal/capture', handlePayPalCapture);

router.post('/webhook/paypal', async (req, res) => {
    try {
        const isValid = await verifyPayPalWebhook(req.headers, req.body);
        if (!isValid) {
            console.warn('[PayPal Webhook] Invalid signature');
            return res.status(400).send('Invalid signature');
        }

        const event = req.body;
        if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
            const resource = event.resource || {};
            const metadata = parsePayPalCustomId(resource.custom_id);
            if (metadata) {
                await confirmSimplyBookBooking(metadata, `paypal:${resource.id || event.id}`);
            } else {
                console.warn('[PayPal Webhook] PAYMENT.CAPTURE.COMPLETED missing custom_id metadata');
            }
        }

        return res.status(200).json({ received: true });
    } catch (error) {
        console.error('[PayPal Webhook] Error:', error.message);
        return res.status(500).send('Webhook processing failed');
    }
});

async function stripeWebhookHandler(req, res) {
    const signature = req.headers['stripe-signature'];
    let event;

    try {
        event = constructStripeWebhookEvent(req.body, signature);
    } catch (error) {
        console.error('[Stripe Webhook] Signature verification failed:', error.message);
        return res.status(400).send(`Webhook Error: ${error.message}`);
    }

    try {
        if (event.type === 'checkout.session.completed') {
            const session = event.data.object;
            if (session.payment_status === 'paid') {
                await confirmSimplyBookBooking(session.metadata, `stripe:${session.id}`);
            }
        }
        return res.json({ received: true });
    } catch (error) {
        console.error('[Stripe Webhook] Processing error:', error.message);
        return res.status(500).json({ error: error.message });
    }
}

router.get('/services', async (req, res) => {
    try {
        const [services, locations] = await Promise.allSettled([
            callSimplyBook('getEventList'),
            callSimplyBook('getLocationList', [], true)
        ]);

        const servicesData = services.status === 'fulfilled' ? services.value : {};

        const locArray = (locations.status === 'fulfilled' && locations.value)
            ? (Array.isArray(locations.value) ? locations.value : Object.values(locations.value))
            : [];

        const locationMap = {};
        locArray
            .filter((loc) => loc?.id)
            .forEach((loc) => { locationMap[String(loc.id)] = loc; });

        const serviceEntries = Array.isArray(servicesData)
            ? servicesData.map((s, i) => [String(i), s])
            : Object.entries(servicesData);

        const enrichedServices = Object.fromEntries(serviceEntries.map(([key, svc]) => {
            const locId = String(svc.location_id || svc.location || '');
            const matchedLoc = locationMap[locId] || null;

            return [key, {
                ...svc,
                _location: matchedLoc
                    ? {
                        name: matchedLoc.name || '',
                        address: matchedLoc.address || '',
                        city: matchedLoc.city || '',
                        country: matchedLoc.country || '',
                        zip: matchedLoc.zip || matchedLoc.postal_code || ''
                    }
                    : null
            }];
        }));

        res.json({ success: true, data: enrichedServices });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/performers', async (req, res) => {
    try {
        const { serviceId } = req.query;
        const allPerformers = await callSimplyBook('getUnitList');

        const respondAll = () => res.json({ success: true, data: allPerformers });

        const respondFiltered = async () => {
            const allServices = await callSimplyBook('getEventList');
            const selectedService = allServices[serviceId];

            const respondNotFound = () => res.status(404).json({ success: false, error: 'Service not found' });

            const respondMatched = () => {
                const unitMap = selectedService.unit_map;
                const hasUnits = unitMap && Object.keys(unitMap).length > 0;

                const filteredPerformers = hasUnits
                    ? Object.fromEntries(
                        Object.entries(allPerformers)
                            .filter(([unitId]) => Object.prototype.hasOwnProperty.call(unitMap, unitId))
                    )
                    : allPerformers;

                return res.json({ success: true, data: filteredPerformers });
            };

            return selectedService ? respondMatched() : respondNotFound();
        };

        return serviceId ? respondFiltered() : respondAll();
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/first-working-day', async (req, res) => {
    try {
        const { unitId } = req.query;
        const missing = !unitId;
        const date = missing ? null : await callSimplyBook('getFirstWorkingDay', [unitId]);

        return missing
            ? res.status(400).json({ error: 'Missing unitId' })
            : res.json({ success: true, date });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/calendar', async (req, res) => {
    try {
        const { year, month, unitId } = req.query;
        const missing = !year || !month || !unitId;
        const calendar = missing ? null : await callSimplyBook('getWorkCalendar', [year, month, unitId]);

        return missing
            ? res.status(400).json({ error: 'Missing params' })
            : res.json({ success: true, data: calendar });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/slots', async (req, res) => {
    try {
        const { date, eventId, unitId, count } = req.query;
        const missing = !date || !eventId || !unitId;
        const matrix = missing
            ? null
            : await callSimplyBook('getStartTimeMatrix', [date, date, eventId, unitId, parseInt(count) || 1]);

        return missing
            ? res.status(400).json({ error: 'Missing params' })
            : res.json({ success: true, data: matrix });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/intake-forms', async (req, res) => {
    try {
        const { serviceId } = req.query;
        const missing = !serviceId;
        const fieldsRaw = missing ? null : await callSimplyBook('getAdditionalFields', [serviceId]);
        const fieldsArray = fieldsRaw
            ? (Array.isArray(fieldsRaw) ? fieldsRaw : Object.values(fieldsRaw))
            : [];

        return missing
            ? res.status(400).json({ success: false, error: 'Missing serviceId' })
            : res.json({ success: true, data: fieldsArray });
    } catch (error) {
        console.error('Error fetching intake forms:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/validate-promo', async (req, res) => {
    try {
        const { code } = req.query;
        const missing = !code;
        const promoInfo = missing ? null : await callSimplyBook('getPromocodeInfo', [code]);

        return missing
            ? res.status(400).json({ success: false, error: 'Missing promo code' })
            : (promoInfo
                ? res.json({ success: true, data: promoInfo })
                : res.json({ success: false, error: 'Invalid promo code' }));
    } catch (error) {
        console.error('Error validating promo code:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

module.exports = {
    bookingRouter: router,
    stripeWebhookHandler
};
