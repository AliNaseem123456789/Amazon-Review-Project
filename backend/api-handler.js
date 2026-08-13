// api-handler.js
// Express app wrapped with serverless-http. Same routes as the original
// server.js, minus the cron blocks and app.listen (API Gateway/HTTP API
// invokes this per-request instead of a long-running server).
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const serverless = require('serverless-http');

const {
    MARKETPLACE_ID,
    API_BASE,
    orderLimiter,
    buyerInfoLimiter,
    solicitationLimiter,
    withRetry,
    processReviewRequests,
    checkAllReviews
} = require('./review-bot');
const { getAccessToken } = require('./token-manager');

const app = express();
app.use(cors());
app.use(express.json());

// Proxy orders endpoint (for UI)
app.get('/api/orders', async (req, res) => {
    try {
        const { createdAfter } = req.query;
        const accessToken = await getAccessToken();
        const url = `${API_BASE}/orders/v0/orders`;

        const response = await orderLimiter.schedule(() =>
            withRetry(() => axios.get(url, {
                params: {
                    MarketplaceIds: MARKETPLACE_ID,
                    CreatedAfter: createdAfter || '2026-01-01T00:00:00Z'
                },
                headers: { 'x-amz-access-token': accessToken }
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
        const accessToken = await getAccessToken();
        const url = `${API_BASE}/orders/v0/orders/${orderId}/buyerInfo`;

        const response = await buyerInfoLimiter.schedule(() =>
            withRetry(() => axios.get(url, {
                headers: { 'x-amz-access-token': accessToken }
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
        const accessToken = await getAccessToken();
        const url = `${API_BASE}/solicitations/v1/orders/${orderId}`;

        const response = await solicitationLimiter.schedule(() =>
            withRetry(() => axios.get(url, {
                params: {
                    marketplaceIds: MARKETPLACE_ID
                },
                headers: { 'x-amz-access-token': accessToken }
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

        const accessToken = await getAccessToken();
        const checkUrl = `${API_BASE}/solicitations/v1/orders/${orderId}`;
        const checkResponse = await solicitationLimiter.schedule(() =>
            withRetry(() => axios.get(checkUrl, {
                params: {
                    marketplaceIds: MARKETPLACE_ID
                },
                headers: { 'x-amz-access-token': accessToken }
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
                    'x-amz-access-token': accessToken,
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
        const accessToken = await getAccessToken();
        for (const orderId of orderIds) {
            try {
                const checkUrl = `${API_BASE}/solicitations/v1/orders/${orderId}`;
                const response = await solicitationLimiter.schedule(() =>
                    withRetry(() => axios.get(checkUrl, {
                        params: {
                            marketplaceIds: MARKETPLACE_ID
                        },
                        headers: { 'x-amz-access-token': accessToken }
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

// Fetch orders + check review eligibility for all of them in one call.
// GET /api/check-all-reviews?daysBack=30&limit=20
// - daysBack: how far back to pull orders (default 7)
// - limit: max orders to check in this call, capped to stay under API
//   Gateway's 30s hard timeout (default 20). Use "remaining" in the
//   response + a bigger daysBack/offset-style follow-up call to page
//   through more.
app.get('/api/check-all-reviews', async (req, res) => {
    try {
        const daysBack = parseInt(req.query.daysBack, 10) || 7;
        const limit = Math.min(parseInt(req.query.limit, 10) || 20, 20);

        const result = await checkAllReviews(daysBack, limit);
        res.json(result);
    } catch (error) {
        console.error('check-all-reviews error:', error.message);
        res.status(error.response?.status || 500).json({
            error: error.message,
            details: error.response?.data
        });
    }
});

// Manual trigger endpoint (calls the same job the scheduled Lambda runs)
app.post('/api/run-bot', async (req, res) => {
    console.log('🔄 Manual bot trigger from API');
    const result = await processReviewRequests();
    res.json(result);
});

// Health check
app.get('/api/health', (req, res) => {
    res.json({
        status: 'running',
        time: new Date().toISOString(),
        schedule: 'Managed by EventBridge Scheduler (see serverless.yml), not in-process cron'
    });
});

// No app.listen(): API Gateway/HTTP API invokes this handler per-request.
// `serverless offline` simulates that locally.
module.exports.handler = serverless(app);