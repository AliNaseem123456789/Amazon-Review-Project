// server.js
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cron = require('node-cron'); // Add this
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

const ACCESS_TOKEN = process.env.SP_API_ACCESS_TOKEN;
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
                await new Promise(resolve => setTimeout(resolve, waitTime));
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

// Create rate limiters
const buyerInfoLimiter = new RateLimiter(RATE_LIMIT.REQUESTS_PER_SECOND);
const orderLimiter = new RateLimiter(RATE_LIMIT.REQUESTS_PER_SECOND);
const solicitationLimiter = new RateLimiter(RATE_LIMIT.REQUESTS_PER_SECOND);

// ============ RETRY UTILITY ============
async function withRetry(fn, maxRetries = 3, initialBackoff = 2000) {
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
            await new Promise(resolve => setTimeout(resolve, backoff));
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
    
    const url = `${API_BASE}/orders/v0/orders`;
    const response = await orderLimiter.schedule(() => 
        withRetry(() => axios.get(url, {
            params: {
                MarketplaceIds: MARKETPLACE_ID,
                CreatedAfter: `${createdAfter}T00:00:00Z`
            },
            headers: { 'x-amz-access-token': ACCESS_TOKEN }
        }))
    );
    
    return response.data.payload?.Orders || [];
}

async function checkReviewAvailability(orderId) {
    const url = `${API_BASE}/solicitations/v1/orders/${orderId}`;
    const response = await solicitationLimiter.schedule(() => 
        withRetry(() => axios.get(url, {
            params: { marketplaceIds: MARKETPLACE_ID },
            headers: { 'x-amz-access-token': ACCESS_TOKEN }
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

    const response = await solicitationLimiter.schedule(() => 
        withRetry(() => axios.post(check.postUrl, {}, {
            headers: { 
                'x-amz-access-token': ACCESS_TOKEN,
                'Content-Type': 'application/json'
            }
        }))
    );

    return { 
        success: response.status === 202,
        status: response.status
    };
}

// ============ MAIN CRON JOB FUNCTION ============
async function processReviewRequests() {
    console.log('========================================');
    console.log(`🔄 Review Bot Started at ${new Date().toLocaleString()}`);
    console.log('========================================');

    try {
        // Fetch orders from last 7 days
        console.log('📦 Fetching orders from last 7 days...');
        const orders = await fetchOrders(7);
        console.log(`   Found ${orders.length} total orders`);

        // Filter shipped orders
        const shippedOrders = orders.filter(o => o.OrderStatus === 'Shipped');
        console.log(`📨 ${shippedOrders.length} shipped orders`);

        if (shippedOrders.length === 0) {
            console.log('✅ No shipped orders found - nothing to process');
            console.log('========================================');
            return;
        }

        // Process each order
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

                // Wait between requests (1.2 seconds to respect rate limits)
                if (index < shippedOrders.length - 1) {
                    await new Promise(r => setTimeout(r, 1200));
                }

            } catch (error) {
                failed++;
                console.log(`   ❌ Error: ${error.message}`);
            }
        }

        // Print summary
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

// ============ CRON SCHEDULES ============

// 1. Daily at 9:00 AM (Primary)
cron.schedule('0 9 * * *', async () => {
    console.log(`⏰ Daily cron triggered at ${new Date().toLocaleString()}`);
    await processReviewRequests();
}, {
    timezone: "America/Los_Angeles"
});

// 2. Every 6 hours (Backup to catch new orders)
// cron.schedule('* * * * *', async () => {
cron.schedule('0 */6 * * *', async () => {
    console.log(`⏰ 6-hour cron triggered at ${new Date().toLocaleString()}`);
    await processReviewRequests();
}, {
    timezone: "America/Los_Angeles"
});

// ============ EXPRESS API ROUTES ============

// Proxy orders endpoint (for UI)
app.get('/api/orders', async (req, res) => {
    try {
        const { createdAfter } = req.query;
        const url = `${API_BASE}/orders/v0/orders`;
        
        const response = await orderLimiter.schedule(() => 
            withRetry(() => axios.get(url, {
                params: {
                    MarketplaceIds: MARKETPLACE_ID,
                    CreatedAfter: createdAfter || '2026-01-01T00:00:00Z'
                },
                headers: { 'x-amz-access-token': ACCESS_TOKEN }
            }))
        );
        
        res.json(response.data);
    } catch (error) {
        console.error('Orders API Error:', error.message);
        res.status(error.response?.status || 500).json({ 
            error: error.message,
            details: error.response?.data
        });
    }
});

// Proxy buyer info endpoint
app.get('/api/orders/:orderId/buyerInfo', async (req, res) => {
    try {
        const { orderId } = req.params;
        const url = `${API_BASE}/orders/v0/orders/${orderId}/buyerInfo`;
        
        const response = await buyerInfoLimiter.schedule(() => 
            withRetry(() => axios.get(url, {
                headers: { 'x-amz-access-token': ACCESS_TOKEN }
            }))
        );
        
        res.json(response.data);
    } catch (error) {
        const status = error.response?.status || 500;
        console.error(`BuyerInfo Error for ${req.params.orderId}:`, error.message);
        
        if (status === 429) {
            res.status(200).json({ 
                payload: { AmazonOrderId: req.params.orderId },
                _rateLimited: true,
                message: 'Rate limit hit, try again later'
            });
        } else {
            res.status(status).json({ 
                error: error.message,
                details: error.response?.data
            });
        }
    }
});

// Check review eligibility
app.get('/api/orders/:orderId/check-review', async (req, res) => {
    try {
        const { orderId } = req.params;
        const url = `${API_BASE}/solicitations/v1/orders/${orderId}`;
        
        const response = await solicitationLimiter.schedule(() => 
            withRetry(() => axios.get(url, {
                params: {
                    marketplaceIds: MARKETPLACE_ID
                },
                headers: { 'x-amz-access-token': ACCESS_TOKEN }
            }))
        );

        const actions = response.data?._embedded?.actions || [];
        const reviewAction = actions.find(
            action => action.name === 'productReviewAndSellerFeedback'
        );
        
        const isAvailable = !!reviewAction && reviewAction.disabled !== true;
        const postUrl = reviewAction?._links?.self?.href || null;

        res.json({
            orderId,
            isAvailable,
            postUrl: postUrl ? `${API_BASE}${postUrl}` : null,
            reviewAction: reviewAction || null,
            fullResponse: response.data
        });
    } catch (error) {
        const status = error.response?.status || 500;
        console.error(`Check review error for ${req.params.orderId}:`, error.message);
        
        res.status(status).json({ 
            error: error.message,
            isAvailable: false,
            orderId: req.params.orderId
        });
    }
});

// Send review request
app.post('/api/send-review', async (req, res) => {
    try {
        const { orderId } = req.body;
        
        if (!orderId) {
            return res.status(400).json({ 
                error: 'Order ID is required',
                success: false 
            });
        }

        const checkUrl = `${API_BASE}/solicitations/v1/orders/${orderId}`;
        const checkResponse = await solicitationLimiter.schedule(() => 
            withRetry(() => axios.get(checkUrl, {
                params: {
                    marketplaceIds: MARKETPLACE_ID
                },
                headers: { 'x-amz-access-token': ACCESS_TOKEN }
            }))
        );

        const actions = checkResponse.data?._embedded?.actions || [];
        const reviewAction = actions.find(
            action => action.name === 'productReviewAndSellerFeedback'
        );

        if (!reviewAction) {
            return res.status(400).json({
                error: 'Review solicitation not available for this order',
                success: false,
                reason: 'No productReviewAndSellerFeedback action found'
            });
        }

        if (reviewAction.disabled) {
            return res.status(400).json({
                error: 'Review solicitation is disabled for this order',
                success: false,
                reason: reviewAction.disabledReason || 'Not eligible'
            });
        }

        const postUrl = reviewAction?._links?.self?.href;
        if (!postUrl) {
            return res.status(500).json({
                error: 'Could not determine POST URL for solicitation',
                success: false
            });
        }

        const fullPostUrl = `${API_BASE}${postUrl}`;
        const sendResponse = await solicitationLimiter.schedule(() => 
            withRetry(() => axios.post(fullPostUrl, {}, {
                headers: { 
                    'x-amz-access-token': ACCESS_TOKEN,
                    'Content-Type': 'application/json'
                }
            }))
        );

        if (sendResponse.status === 202) {
            res.json({
                success: true,
                message: `Review request successfully sent for order ${orderId}`,
                status: sendResponse.status,
                orderId: orderId
            });
        } else {
            res.json({
                success: true,
                message: `Review request processed for order ${orderId}`,
                status: sendResponse.status,
                data: sendResponse.data
            });
        }

    } catch (error) {
        console.error('Error sending review:', error.response?.data || error.message);
        
        const status = error.response?.status || 500;
        const errorData = error.response?.data;
        let errorMessage = 'Failed to send review request';

        if (status === 400) {
            errorMessage = 'Invalid request: Order not eligible or already solicited';
        } else if (status === 403) {
            errorMessage = 'Forbidden: Check your API permissions for Buyer Solicitation role';
        } else if (status === 404) {
            errorMessage = 'Order not found or marketplace ID invalid';
        } else if (status === 429) {
            errorMessage = 'Rate limit exceeded. Please wait and try again';
        }

        res.status(status || 500).json({
            error: errorMessage,
            success: false,
            details: errorData || error.message,
            orderId: req.body.orderId
        });
    }
});

// Batch check review eligibility
app.post('/api/orders/batch-check-reviews', async (req, res) => {
    try {
        const { orderIds } = req.body;
        
        if (!orderIds || !Array.isArray(orderIds) || orderIds.length === 0) {
            return res.status(400).json({
                error: 'Please provide an array of order IDs',
                success: false
            });
        }

        const results = [];
        for (const orderId of orderIds) {
            try {
                const checkUrl = `${API_BASE}/solicitations/v1/orders/${orderId}`;
                const response = await solicitationLimiter.schedule(() => 
                    withRetry(() => axios.get(checkUrl, {
                        params: {
                            marketplaceIds: MARKETPLACE_ID
                        },
                        headers: { 'x-amz-access-token': ACCESS_TOKEN }
                    }))
                );

                const actions = response.data?._embedded?.actions || [];
                const reviewAction = actions.find(
                    action => action.name === 'productReviewAndSellerFeedback'
                );
                
                const isAvailable = !!reviewAction && reviewAction.disabled !== true;
                const postUrl = reviewAction?._links?.self?.href || null;

                results.push({
                    orderId,
                    isAvailable,
                    postUrl: postUrl ? `${API_BASE}${postUrl}` : null,
                    disabledReason: reviewAction?.disabledReason || null
                });
            } catch (error) {
                results.push({
                    orderId,
                    isAvailable: false,
                    error: error.message
                });
            }
        }

        res.json({
            success: true,
            results
        });
    } catch (error) {
        res.status(500).json({
            error: error.message,
            success: false
        });
    }
});

// ============ NEW: Manual trigger endpoint ============
app.post('/api/run-bot', async (req, res) => {
    console.log('🔄 Manual bot trigger from API');
    const result = await processReviewRequests();
    res.json(result);
});

// ============ NEW: Health check ============
app.get('/api/health', (req, res) => {
    res.json({
        status: 'running',
        time: new Date().toISOString(),
        nextCron: 'Daily at 9:00 AM and every 6 hours'
    });
});

// ============ START SERVER ============
app.listen(3000, () => {
    console.log('========================================');
    console.log('🚀 Server running on port 3000');
    console.log('========================================');
    console.log('📅 Cron Jobs Scheduled:');
    console.log('   ✅ Daily at 9:00 AM (Pacific Time)');
    console.log('   ✅ Every 6 hours (Pacific Time)');
    console.log('   ⏰ Timezone: America/Los_Angeles');
    console.log('----------------------------------------');
    console.log('📋 API Endpoints:');
    console.log('   GET  /api/orders');
    console.log('   GET  /api/orders/:orderId/buyerInfo');
    console.log('   GET  /api/orders/:orderId/check-review');
    console.log('   POST /api/send-review');
    console.log('   POST /api/orders/batch-check-reviews');
    console.log('   POST /api/run-bot (manual trigger)');
    console.log('   GET  /api/health');
    console.log('========================================');
    
    // Optional: Run once on startup
    // Uncomment the line below to run immediately when server starts
    // setTimeout(() => processReviewRequests(), 5000);
});

// Graceful shutdown
process.on('SIGINT', () => {
    console.log('\n👋 Shutting down gracefully...');
    process.exit(0);
});