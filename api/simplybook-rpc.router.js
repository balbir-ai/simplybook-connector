const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const { createMollieClient } = require('@mollie/api-client');

const router = express.Router();

const SIMPLYBOOK_URL = 'https://user-api.simplybook.me';
const COMPANY_LOGIN = process.env.SIMPLYBOOK_COMPANY_LOGIN;
const API_KEY = process.env.SIMPLYBOOK_API_KEY;
const SECRET_KEY = process.env.SIMPLYBOOK_API_SECRET;
const MOLLIE_API_KEY = process.env.MOLLIE_API_KEY;

const BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://mh-consultation-booking-olive.vercel.app').replace(/\/$/, '');

const mollieClient = createMollieClient({ apiKey: MOLLIE_API_KEY });
router.get('/mollie-methods-check', async (req, res) => {
    try {
        const response = await axios.get(
            'https://api.mollie.com/v2/methods',
            {
                headers: {
                    Authorization: `Bearer ${MOLLIE_API_KEY}`
                },
                params: {
                    'amount[currency]': 'EUR',
                    'amount[value]': '49.00'
                },
                timeout: 10000
            }
        );

        const methods = response.data._embedded?.methods || [];

        return res.json({
            success: true,
            mode: MOLLIE_API_KEY?.startsWith('live_')
                ? 'live'
                : 'test',
            amount: '49.00',
            currency: 'EUR',
            totalMethods: methods.length,
            methods: methods.map(method => ({
                id: method.id,
                description: method.description,
                status: method.status
            }))
        });

    } catch (error) {
        console.error('Mollie methods error:', {
            status: error.response?.status,
            data: error.response?.data
        });

        return res.status(500).json({
            success: false,
            error: 'Unable to retrieve Mollie payment methods',
            status: error.response?.status,
            details: error.response?.data?.detail
        });
    }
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

async function applyCouponToInvoice(invoiceId, code, adminToken) {
  if (!invoiceId || !code || !adminToken) {
    throw new Error('Missing coupon application data');
  }

  const response = await axios.put(
    `https://user-api-v2.simplybook.me/admin/invoices/${encodeURIComponent(invoiceId)}/apply-promo-code`,
    { code: code.trim() },
    {
      headers: {
        'Content-Type': 'application/json',
        'X-Company-Login': COMPANY_LOGIN,
        'X-Token': adminToken
      }
    }
  );

  return response.data;
}

router.post('/book', async (req, res) => {
    try {
        console.log('VERSION 8.0 (Dynamic Pricing) IS LIVE');

       let {
  eventId,
  serviceTitle,
  servicePrice,
  unitId,
  date,
  time,
  clientData,
  additionalFields,
  couponCode
} = req.body;

couponCode = typeof couponCode === 'string'
  ? couponCode.trim()
  : '';
  if (couponCode) {
    return res.status(422).json({
      success: false,
      error: 'Coupon checkout is not yet enabled. No booking or payment was created.'
    });
  }

        console.log('Raw Payload Received:', { eventId, serviceTitle, additionalFields });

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

        console.log('SimplyBook Booking Result:', JSON.stringify(bookingResult));

        const webhookUrl = `${BASE_URL}/api/webhook/mollie`;
        const displayTitle = serviceTitle || 'Consultation';
        const bookingRef = bookingResult.code || bookingResult.id || 'Ref';

        const rawPrice = String(servicePrice || '').replace(/[^0-9.]/g, '').trim();
        const parsedPrice = parseFloat(rawPrice);
        if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
            return res.status(400).json({ success: false, error: 'Invalid service price' });
        }
        const paymentAmount = parsedPrice.toFixed(2);

        console.log(`[Pricing] Received servicePrice: "${servicePrice}" → using: ${paymentAmount}`);

        const payment = await mollieClient.payments.create({
            amount: { value: paymentAmount, currency: 'EUR' },
            description: `${displayTitle} - ${clientData.name} (#${bookingRef})`,
            redirectUrl: `https://maharishi-ayurveda-de.myshopify.com/pages/booking-success`,
            webhookUrl: webhookUrl,
            metadata: {
                booking_id: bookingResult.id,
                booking_hash: bookingResult.hash,
                client_email: clientData.email
            }
        });

        res.json({
            success: true,
            paymentUrl: payment.getCheckoutUrl()
        });

    } catch (error) {
        console.error('Booking Error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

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

        console.log(locArray.length
            ? `[Services] Loaded ${locArray.length} location(s) from SimplyBook.`
            : '[Services] getLocationList not available or failed — locations will be empty.');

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

const processedPayments = new Set();

router.post('/webhook/mollie', async (req, res) => {
    res.send('OK');

    try {
        const paymentId = req.body.id;
        const missingId = !paymentId;
        const duplicate = !missingId && processedPayments.has(paymentId);

        const processPaid = async () => {
            const payment = await mollieClient.payments.get(paymentId);
            console.log(`[Webhook] Payment status: ${payment.status}`);

            const isPaid = payment.status === 'paid';

            const confirm = async () => {
                const { booking_id, booking_hash, client_email } = payment.metadata;
                console.log(`[Webhook] Payment paid. Confirming booking: ${booking_id} (client: ${client_email})`);

                const sign = crypto.createHash('md5').update(booking_id + booking_hash + SECRET_KEY).digest('hex');
                console.log(`[Webhook] Computed sign for booking ${booking_id}: ${sign}`);

                await callSimplyBook('confirmBooking', [booking_id, sign]);
                processedPayments.add(paymentId);

                console.log(`[Webhook] Booking ${booking_id} confirmed. SimplyBook will send email to ${client_email}.`);
            };

            return isPaid
                ? confirm()
                : console.log(`[Webhook] Payment ${paymentId} is not paid (status: ${payment.status}). No action taken.`);
        };

        return missingId
            ? console.warn('[Webhook] Received request with no paymentId — ignoring.')
            : duplicate
                ? console.log(`[Webhook] Payment ${paymentId} already processed — skipping duplicate.`)
                : processPaid();
    } catch (error) {
        console.error('[Webhook] Error processing Mollie webhook:', error.message);
    }
});

module.exports = router;
