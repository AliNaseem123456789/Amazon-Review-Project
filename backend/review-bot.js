// review-bot.js
// Core bot logic — no Express, no cron, no app.listen.
// Shared by both api-handler.js (HTTP routes) and scheduled-handler.js (EventBridge target).

const axios = require('axios');
const { getAccessToken } = require('./token-manager');

const MARKETPLACE_ID = process.env.MARKETPLACE_ID;
const API_BASE = process.env.API_BASE_URL;

// ============ RATE LIMITING CONFIGURATION ============
const RATE_LIMIT = {
    REQUESTS_PER_SECOND: 1,
    BATCH_DELAY_MS: 1200,
    MAX_RETRIES: 3,
    INITIAL_BACKOFF_MS: 2000
};

// ============ RATE LIMITING UTILITY ============
class RateLimiter {
    constructor(requestsPerSecond = 1) {
        this.queue = [];
        this.processing = false;
        this.minDelay = 1000 / requestsPerSecond;
        this.lastRequestTime = 0;
    }

    async schedule(fn) {
        return new Promise((resolve, reject) => {
            this.queue.push({ fn, resolve, reject });
            if (!this.processing) {
                this.processQueue();
            }
        });
    }

    async processQueue() {
        if (this.queue.length === 0) {
            this.processing = false;
            return;
        }

        this.processing = true;
        const { fn, resolve, reject } = this.queue.shift();

        try {
            const now = Date.now();
            const timeSinceLastRequest = now - this.lastRequestTime;
            const waitTime = Math.max(0, this.minDelay - timeSinceLastRequest);

            if (waitTime > 0) {
                await new Promise(r => setTimeout(r, waitTime));
            }

            const result = await fn();
            this.lastRequestTime = Date.now();
            resolve(result);
        } catch (error) {
            reject(error);
        }

        this.processQueue();
    }
}

// Note: these limiters live for the lifetime of one Lambda container/invocation.
// If two containers run concurrently (e.g. scheduled + manual trigger overlap),
// each has its own limiter — see reservedConcurrency: 1 in serverless.yml.
const buyerInfoLimiter = new RateLimiter(RATE_LIMIT.REQUESTS_PER_SECOND);
const orderLimiter = new RateLimiter(RATE_LIMIT.REQUESTS_PER_SECOND);
const solicitationLimiter = new RateLimiter(RATE_LIMIT.REQUESTS_PER_SECOND);

// ============ RETRY UTILITY ============
async function withRetry(fn, maxRetries = RATE_LIMIT.MAX_RETRIES, initialBackoff = RATE_LIMIT.INITIAL_BACKOFF_MS) {
    let lastError;
    let backoff = initialBackoff;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;

            const isRetryable = error.response?.status === 429 ||
                               error.response?.status >= 500 ||
                               error.code === 'ECONNRESET';

            if (!isRetryable || attempt === maxRetries - 1) {
                throw error;
            }

            console.log(`Retry attempt ${attempt + 1} after ${backoff}ms`);
            await new Promise(r => setTimeout(r, backoff));
            backoff *= 2;
        }
    }

    throw lastError;
}

// ============ AMAZON API FUNCTIONS ============
async function fetchOrders(daysBack = 7) {
    const date = new Date();
    date.setDate(date.getDate() - daysBack);
    const createdAfter = date.toISOString().split('T')[0];

    const accessToken = await getAccessToken();
    const url = `${API_BASE}/orders/v0/orders`;
    const response = await orderLimiter.schedule(() =>
        withRetry(() => axios.get(url, {
            params: {
                MarketplaceIds: MARKETPLACE_ID,
                CreatedAfter: `${createdAfter}T00:00:00Z`
            },
            headers: { 'x-amz-access-token': accessToken }
        }))
    );

    return response.data.payload?.Orders || [];
}

async function checkReviewAvailability(orderId) {
    const accessToken = await getAccessToken();
    const url = `${API_BASE}/solicitations/v1/orders/${orderId}`;
    const response = await solicitationLimiter.schedule(() =>
        withRetry(() => axios.get(url, {
            params: { marketplaceIds: MARKETPLACE_ID },
            headers: { 'x-amz-access-token': accessToken }
        }))
    );

    const actions = response.data?._embedded?.actions || [];
    const reviewAction = actions.find(a => a.name === 'productReviewAndSellerFeedback');

    return {
        isAvailable: !!reviewAction && reviewAction.disabled !== true,
        postUrl: reviewAction?._links?.self?.href ? `${API_BASE}${reviewAction._links.self.href}` : null,
        disabledReason: reviewAction?.disabledReason || null
    };
}

async function sendReviewRequest(orderId) {
    const check = await checkReviewAvailability(orderId);

    if (!check.isAvailable) {
        return {
            success: false,
            error: 'Not eligible',
            disabledReason: check.disabledReason
        };
    }

    const accessToken = await getAccessToken();
    const response = await solicitationLimiter.schedule(() =>
        withRetry(() => axios.post(check.postUrl, {}, {
            headers: {
                'x-amz-access-token': accessToken,
                'Content-Type': 'application/json'
            }
        }))
    );

    return {
        success: response.status === 202,
        status: response.status
    };
}

// ============ MAIN JOB FUNCTION ============
async function processReviewRequests() {
    console.log('========================================');
    console.log(`🔄 Review Bot Started at ${new Date().toLocaleString()}`);
    console.log('========================================');

    try {
        console.log('📦 Fetching orders from last 7 days...');
        const orders = await fetchOrders(7);
        console.log(`   Found ${orders.length} total orders`);

        const shippedOrders = orders.filter(o => o.OrderStatus === 'Shipped');
        console.log(`📨 ${shippedOrders.length} shipped orders`);

        if (shippedOrders.length === 0) {
            console.log('✅ No shipped orders found - nothing to process');
            console.log('========================================');
            return { sent: 0, notEligible: 0, failed: 0, alreadySent: 0, total: 0 };
        }

        let sent = 0;
        let notEligible = 0;
        let failed = 0;
        let alreadySent = 0;

        console.log('----------------------------------------');
        console.log('📋 Processing orders...');

        for (const [index, order] of shippedOrders.entries()) {
            const orderId = order.AmazonOrderId;
            console.log(`[${index + 1}/${shippedOrders.length}] Checking ${orderId}...`);

            try {
                const result = await sendReviewRequest(orderId);

                if (result.success) {
                    sent++;
                    console.log(`   ✅ REVIEW SENT for ${orderId}`);
                } else if (result.error === 'Not eligible') {
                    if (result.disabledReason?.includes('already')) {
                        alreadySent++;
                        console.log(`   ⏭️ Already sent for ${orderId}`);
                    } else {
                        notEligible++;
                        console.log(`   ⏭️ Not eligible: ${result.disabledReason || 'No reason provided'}`);
                    }
                } else {
                    failed++;
                    console.log(`   ❌ Failed: ${result.error}`);
                }

                if (index < shippedOrders.length - 1) {
                    await new Promise(r => setTimeout(r, RATE_LIMIT.BATCH_DELAY_MS));
                }

            } catch (error) {
                failed++;
                console.log(`   ❌ Error: ${error.message}`);
            }
        }

        console.log('----------------------------------------');
        console.log('📊 SUMMARY');
        console.log(`   ✅ Sent: ${sent}`);
        console.log(`   ⏭️ Already Sent: ${alreadySent}`);
        console.log(`   ⏭️ Not Eligible: ${notEligible}`);
        console.log(`   ❌ Failed: ${failed}`);
        console.log(`   📦 Total Shipped: ${shippedOrders.length}`);
        console.log('========================================');
        console.log(`✅ Review Bot Completed at ${new Date().toLocaleString()}`);
        console.log('========================================\n');

        return { sent, notEligible, failed, alreadySent, total: shippedOrders.length };

    } catch (error) {
        console.error('❌ Job failed with error:', error.message);
        console.error(error.stack);
        console.log('========================================\n');
        return { error: error.message };
    }
}

// Fetches shipped orders and checks review eligibility for each — used by
// the /api/check-all-reviews route so the frontend doesn't need to manually
// pass in an orderIds array. Capped via `limit` since API Gateway hard-times
// out HTTP requests at 30s, and each check takes ~1-2s due to rate limiting.
async function checkAllReviews(daysBack = 7, limit = 20) {
    const orders = await fetchOrders(daysBack);
    const shippedOrders = orders.filter(o => o.OrderStatus === 'Shipped');
    const ordersToCheck = shippedOrders.slice(0, limit);

    const results = [];
    for (const order of ordersToCheck) {
        const orderId = order.AmazonOrderId;
        try {
            const check = await checkReviewAvailability(orderId);
            results.push({
                orderId,
                isAvailable: check.isAvailable,
                disabledReason: check.disabledReason
            });
        } catch (error) {
            results.push({ orderId, isAvailable: false, error: error.message });
        }
    }

    return {
        totalShipped: shippedOrders.length,
        checked: ordersToCheck.length,
        remaining: shippedOrders.length - ordersToCheck.length,
        eligible: results.filter(r => r.isAvailable).length,
        results
    };
}

module.exports = {
    MARKETPLACE_ID,
    API_BASE,
    RATE_LIMIT,
    buyerInfoLimiter,
    orderLimiter,
    solicitationLimiter,
    withRetry,
    fetchOrders,
    checkReviewAvailability,
    sendReviewRequest,
    processReviewRequests,
    checkAllReviews
};