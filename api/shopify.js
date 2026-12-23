const { ApiVersion, shopifyApp } = require('@shopify/shopify-app-express');
const { MemorySessionStorage } = require('@shopify/shopify-app-session-storage-memory');

const rawHost = process.env.HOST || process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const hostUrl = new URL(rawHost.startsWith('http') ? rawHost : `https://${rawHost}`);

const isShopifyConfigured = Boolean(
    process.env.SHOPIFY_API_KEY && process.env.SHOPIFY_API_SECRET
);

const shopify = shopifyApp({
    api: {
        apiKey: process.env.SHOPIFY_API_KEY || 'unconfigured_api_key',
        apiSecretKey: process.env.SHOPIFY_API_SECRET || 'unconfigured_api_secret',
        scopes: (process.env.SHOPIFY_APP_SCOPES || 'write_app_proxy')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        hostName: hostUrl.host,
        hostScheme: hostUrl.protocol.replace(':', ''),
        apiVersion: ApiVersion.January25,
        isEmbeddedApp: false
    },
    auth: {
        path: '/api/auth',
        callbackPath: '/api/auth/callback'
    },
    webhooks: {
        path: '/api/webhooks'
    },
    sessionStorage: new MemorySessionStorage()
});

/**
 * Express middleware that verifies Shopify App Proxy HMAC signatures.
 * Rejects unauthenticated or tampered proxy requests with 401.
 */
async function verifyAppProxy(req, res, next) {
    if (!isShopifyConfigured) {
        return res.status(503).json({
            success: false,
            error: 'Shopify app credentials are not configured'
        });
    }

    try {
        const isValid = await shopify.api.utils.validateHmac(req.query, {
            signator: 'appProxy'
        });

        if (!isValid) {
            return res.status(401).json({
                success: false,
                error: 'Invalid Shopify App Proxy signature'
            });
        }

        req.shopifyProxy = {
            shop: req.query.shop || null,
            loggedInCustomerId: req.query.logged_in_customer_id || null
        };

        return next();
    } catch (error) {
        console.warn('[AppProxy] Signature verification failed:', error.message);
        return res.status(401).json({
            success: false,
            error: 'Unauthorized App Proxy request'
        });
    }
}

module.exports = {
    shopify,
    verifyAppProxy,
    isShopifyConfigured
};
