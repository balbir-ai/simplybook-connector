const axios = require('axios');
const Stripe = require('stripe');

const getStripeClient = () => {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) {
        throw new Error('STRIPE_SECRET_KEY is not configured');
    }
    return new Stripe(key);
};

const getPayPalBaseUrl = () =>
    process.env.PAYPAL_MODE === 'live'
        ? 'https://api-m.paypal.com'
        : 'https://api-m.sandbox.paypal.com';

async function getPayPalAccessToken() {
    const clientId = process.env.PAYPAL_CLIENT_ID;
    const clientSecret = process.env.PAYPAL_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
        throw new Error('PAYPAL_CLIENT_ID or PAYPAL_CLIENT_SECRET is not configured');
    }

    const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const response = await axios.post(
        `${getPayPalBaseUrl()}/v1/oauth2/token`,
        'grant_type=client_credentials',
        {
            headers: {
                Authorization: `Basic ${auth}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            timeout: 10000
        }
    );

    return response.data.access_token;
}

async function createStripeCheckoutSession({
    amountValue,
    title,
    bookingRef,
    clientName,
    clientEmail,
    bookingId,
    bookingHash,
    successUrl,
    cancelUrl
}) {
    const stripe = getStripeClient();
    const unitAmount = Math.round(parseFloat(amountValue) * 100);

    const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        mode: 'payment',
        customer_email: clientEmail || undefined,
        line_items: [
            {
                price_data: {
                    currency: 'eur',
                    product_data: {
                        name: title,
                        description: `${clientName || 'Client'} (#${bookingRef})`
                    },
                    unit_amount: unitAmount
                },
                quantity: 1
            }
        ],
        metadata: {
            booking_id: String(bookingId),
            booking_hash: String(bookingHash),
            client_email: String(clientEmail || '')
        },
        success_url: successUrl,
        cancel_url: cancelUrl
    });

    return {
        provider: 'stripe',
        paymentUrl: session.url,
        sessionId: session.id
    };
}

function constructStripeWebhookEvent(rawBody, signature) {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
        throw new Error('STRIPE_WEBHOOK_SECRET is not configured');
    }
    const stripe = getStripeClient();
    return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
}

async function createPayPalOrder({
    amountValue,
    title,
    bookingRef,
    clientName,
    clientEmail,
    bookingId,
    bookingHash,
    returnUrl,
    cancelUrl
}) {
    const accessToken = await getPayPalAccessToken();
    const customPayload = JSON.stringify({
        booking_id: bookingId,
        booking_hash: bookingHash,
        client_email: clientEmail || ''
    });

    const response = await axios.post(
        `${getPayPalBaseUrl()}/v2/checkout/orders`,
        {
            intent: 'CAPTURE',
            purchase_units: [
                {
                    reference_id: String(bookingRef),
                    description: `${title} - ${clientName || 'Client'} (#${bookingRef})`.slice(0, 127),
                    custom_id: customPayload.slice(0, 127),
                    amount: {
                        currency_code: 'EUR',
                        value: amountValue
                    }
                }
            ],
            application_context: {
                return_url: returnUrl,
                cancel_url: cancelUrl,
                user_action: 'PAY_NOW'
            }
        },
        {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            timeout: 10000
        }
    );

    const approveLink = response.data.links?.find((link) => link.rel === 'approve');
    if (!approveLink?.href) {
        throw new Error('PayPal did not return an approval URL');
    }

    return {
        provider: 'paypal',
        paymentUrl: approveLink.href,
        orderId: response.data.id
    };
}

async function capturePayPalOrder(orderId) {
    const accessToken = await getPayPalAccessToken();
    const response = await axios.post(
        `${getPayPalBaseUrl()}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
        {},
        {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            timeout: 10000
        }
    );

    return response.data;
}

async function verifyPayPalWebhook(headers, webhookEvent) {
    const webhookId = process.env.PAYPAL_WEBHOOK_ID;
    if (!webhookId) {
        throw new Error('PAYPAL_WEBHOOK_ID is not configured');
    }

    const transmissionId = headers['paypal-transmission-id'];
    const transmissionTime = headers['paypal-transmission-time'];
    const certUrl = headers['paypal-cert-url'];
    const authAlgo = headers['paypal-auth-algo'];
    const transmissionSig = headers['paypal-transmission-sig'];

    if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
        return false;
    }

    const accessToken = await getPayPalAccessToken();
    const response = await axios.post(
        `${getPayPalBaseUrl()}/v1/notifications/verify-webhook-signature`,
        {
            auth_algo: authAlgo,
            cert_url: certUrl,
            transmission_id: transmissionId,
            transmission_sig: transmissionSig,
            transmission_time: transmissionTime,
            webhook_id: webhookId,
            webhook_event: webhookEvent
        },
        {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            timeout: 10000
        }
    );

    return response.data?.verification_status === 'SUCCESS';
}

module.exports = {
    createStripeCheckoutSession,
    constructStripeWebhookEvent,
    createPayPalOrder,
    capturePayPalOrder,
    verifyPayPalWebhook,
    getPayPalBaseUrl
};
