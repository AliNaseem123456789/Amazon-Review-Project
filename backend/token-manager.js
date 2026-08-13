// token-manager.js
// Exchanges your LWA refresh token for a short-lived SP-API access token
// automatically, so nothing needs to be pasted in by hand ever again.
//
// Access tokens from LWA expire in ~1 hour (response includes expires_in,
// normally 3600 seconds). This caches the token in memory and only fetches
// a new one when the cached one is close to expiring — which also means a
// warm Lambda container reuses the same token across invocations instead
// of hitting the token endpoint every single time.

const axios = require('axios');

const LWA_CLIENT_ID = process.env.LWA_CLIENT_ID;
const LWA_CLIENT_SECRET = process.env.LWA_CLIENT_SECRET;
const LWA_REFRESH_TOKEN = process.env.LWA_REFRESH_TOKEN;
const LWA_TOKEN_URL = 'https://api.amazon.com/auth/o2/token';

let cachedToken = null;
let tokenExpiresAt = 0; // epoch ms

async function getAccessToken() {
    const now = Date.now();

    // Refresh 5 minutes before actual expiry, not right at the edge.
    if (cachedToken && now < tokenExpiresAt - 5 * 60 * 1000) {
        return cachedToken;
    }

    if (!LWA_CLIENT_ID || !LWA_CLIENT_SECRET || !LWA_REFRESH_TOKEN) {
        throw new Error(
            'Missing LWA_CLIENT_ID / LWA_CLIENT_SECRET / LWA_REFRESH_TOKEN env vars'
        );
    }

    const response = await axios.post(
        LWA_TOKEN_URL,
        new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: LWA_REFRESH_TOKEN,
            client_id: LWA_CLIENT_ID,
            client_secret: LWA_CLIENT_SECRET
        }),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    cachedToken = response.data.access_token;
    tokenExpiresAt = now + response.data.expires_in * 1000;

    console.log(`🔑 Refreshed SP-API access token (expires in ${response.data.expires_in}s)`);
    return cachedToken;
}

module.exports = { getAccessToken };