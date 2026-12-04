const { PostHog } = require('posthog-node');

const requiredPostHogEnvVars = ['POSTHOG_PROJECT_TOKEN', 'POSTHOG_HOST'];
const missingPostHogEnvVars = requiredPostHogEnvVars.filter((variable) => !process.env[variable]);

let posthog = null;
let posthogLogger = null;

if (missingPostHogEnvVars.length > 0) {
    if (process.env.NODE_ENV !== 'production') {
        missingPostHogEnvVars.forEach((variable) => {
            console.warn(`${variable} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${variable} is configured`);
        });
    }
} else {
    posthog = new PostHog(process.env.POSTHOG_PROJECT_TOKEN, {
        host: process.env.POSTHOG_HOST,
        enableExceptionAutocapture: true,
        logs: {
            serviceName: 'n8n-discord-trigger-bot'
        }
    });
    posthogLogger = posthog.logger;
}

module.exports = { posthog, posthogLogger };
