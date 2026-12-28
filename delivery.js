// Helpers for webhook delivery: which webhook applies, hourly totals and switch-off alerts.
// Nothing in here logs or stores a webhook URL, a name or an ID.

const { PermissionFlagsBits } = require('discord.js');

// n8n test URLs only answer while the workflow editor is listening
const N8N_TEST_PATH = /\/webhook-test(?=\/|$)/;

const isN8nTestUrl = (webhookUrl) => {
    try {
        return N8N_TEST_PATH.test(new URL(webhookUrl).pathname);
    } catch {
        return false;
    }
};

const toProductionUrl = (webhookUrl) => {
    const url = new URL(webhookUrl);
    url.pathname = url.pathname.replace(N8N_TEST_PATH, '/webhook');
    return url.toString();
};

// Short label for an axios error, safe to store: never contains a URL
const getErrorType = (error) => {
    if (error.response?.status) return `HTTP ${error.response.status}`;
    if (/^[A-Z][A-Z0-9_]+$/.test(error.code || '')) return error.code;
    return 'OTHER';
};

// In-memory delivery totals. peek() reads them, clear() removes what a backup has saved,
// so events that arrive while a backup is running are kept for the next one.
const createDeliveryStats = (now = () => new Date()) => {
    let since = now().toISOString();
    const counts = { delivered: 0, failed: 0, switchedOff: 0 };
    const errors = {};

    return {
        delivered: () => { counts.delivered++; },
        failed: (error) => {
            const type = getErrorType(error);
            counts.failed++;
            errors[type] = (errors[type] || 0) + 1;
        },
        switchedOff: () => { counts.switchedOff++; },
        peek: () => ({
            since,
            until: now().toISOString(),
            attempted: counts.delivered + counts.failed,
            ...counts,
            errors: { ...errors }
        }),
        clear: (saved) => {
            since = saved.until;
            for (const key of Object.keys(counts)) counts[key] -= saved[key];
            for (const [type, count] of Object.entries(saved.errors)) {
                errors[type] -= count;
                if (errors[type] <= 0) delete errors[type];
            }
        }
    };
};

// Find the webhook for a message or reaction. A thread uses its own webhook if it has one,
// otherwise its parent channel's. webhookChannelId is the row that results are recorded on.
const resolveWebhook = async (db, channelId, channel) => {
    if (channel?.isThread() && channel.parentId) {
        const config = await db.getThreadWebhook(channelId, channel.parentId);
        return config && {
            config,
            webhookChannelId: config.channel_id,
            viaParent: config.channel_id !== channelId
        };
    }

    const config = await db.getChannelWebhook(channelId);
    return config && { config, webhookChannelId: channelId, viaParent: false };
};

const describeError = (error) => {
    const status = error.response?.status;
    if (status === 404 || status === 410) {
        return `the webhook address answered ${status} (not found). In n8n this usually means the workflow is inactive, or the webhook was deleted or changed`;
    }
    if (status === 401 || status === 403) {
        return `the webhook refused the message with error ${status}. Check the webhook's authentication settings`;
    }
    if (status) return `the webhook answered with error ${status}`;
    if (error.code === 'ERR_INVALID_URL') return 'the saved webhook URL is not a valid address';
    return `the bot could not connect to the webhook (${getErrorType(error)})`;
};

const buildSwitchOffMessage = ({ guildName, channelId, webhookUrl, error }) => [
    `⚠️ **Forwarding has stopped for <#${channelId}> in ${guildName}**`,
    '',
    `The last 5 deliveries failed, so the webhook was switched off. On the last try, ${describeError(error)}.`,
    ...(isN8nTestUrl(webhookUrl)
        ? ['', 'This channel uses an n8n **test** URL, which only works while the n8n editor is listening. Please use the production URL instead.']
        : []),
    '',
    '**To turn it back on:**',
    '1. Make sure your workflow is active.',
    `2. Run \`/setup\` in <#${channelId}> with the production webhook URL.`,
    '',
    'Messages sent while it is off are not forwarded later. If you stopped it on purpose, run `/remove` in the channel.'
].join('\n');

// DM the person who ran /setup if they can still manage the channel, otherwise the server owner.
// Returns true if someone was told. Never throws, because an unhandled rejection stops the bot.
const notifySwitchOff = async ({ client, guildId, channelId, adminId, webhookUrl, error }) => {
    try {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) return false;

        const content = buildSwitchOffMessage({ guildName: guild.name, channelId, webhookUrl, error });
        const recipients = [];

        if (adminId) {
            const member = await guild.members.fetch(adminId).catch(() => null);
            const channel = guild.channels.cache.get(channelId);
            const permissions = member && (channel ? member.permissionsIn(channel) : member.permissions);
            if (permissions?.has(PermissionFlagsBits.ManageChannels)) recipients.push(adminId);
        }
        if (guild.ownerId && !recipients.includes(guild.ownerId)) recipients.push(guild.ownerId);

        for (const userId of recipients) {
            try {
                const user = await client.users.fetch(userId);
                await user.send({ content });
                return true;
            } catch {
                // DMs closed or account gone: try the next person
            }
        }
    } catch (dmError) {
        console.error('Error sending switch-off DM:', dmError.message);
    }
    return false;
};

module.exports = {
    isN8nTestUrl,
    toProductionUrl,
    getErrorType,
    createDeliveryStats,
    resolveWebhook,
    buildSwitchOffMessage,
    notifySwitchOff
};
