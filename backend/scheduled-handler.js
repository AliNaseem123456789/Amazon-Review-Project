// scheduled-handler.js
// EventBridge-triggered Lambda. No Express, no HTTP — just runs the job.
// dotenv.config() is a harmless no-op in real Lambda (env vars come from
// serverless.yml / Lambda console); it's only useful for `serverless offline`.
require('dotenv').config();

const { processReviewRequests } = require('./review-bot');

module.exports.handler = async () => {
    const result = await processReviewRequests();

    return {
        statusCode: 200,
        body: JSON.stringify(result)
    };
};