require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { shopify, verifyAppProxy, isShopifyConfigured } = require('./shopify');
const { bookingRouter, stripeWebhookHandler } = require('./simplybook-rpc.router');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

// Stripe webhook must receive raw body before express.json() parses it
app.post(
    '/api/webhook/stripe',
    express.raw({ type: 'application/json' }),
    stripeWebhookHandler
);

// Shopify webhooks (before express.json())
app.post(
    shopify.config.webhooks.path,
    shopify.processWebhooks({ webhookHandlers: {} })
);

app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
    credentials: true
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Shopify OAuth routes
app.get(shopify.config.auth.path, shopify.auth.begin());
app.get(
    shopify.config.auth.callbackPath,
    shopify.auth.callback(),
    shopify.redirectToShopifyOrAppRoot()
);

// Shopify App Proxy routes (https://<shop>.myshopify.com/apps/booking/* -> /proxy/*)
app.use('/proxy', verifyAppProxy, bookingRouter);

// Direct API routes (for PayPal capture/webhooks and direct backend calls)
app.use('/api', bookingRouter);

app.get('/', (req, res) => {
    res.json({
        status: 'ok',
        service: 'MH Consultation Booking Shopify Custom App',
        shopifyConfigured: isShopifyConfigured,
        appProxyPrefix: '/apps/booking'
    });
});

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Shopify Custom App server running on port ${PORT}`);
    });
}

module.exports = app;
