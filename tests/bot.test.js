// Runs the real index.js, delivery.js and backup.js against fakes for Discord, the database and HTTP.
// Needs no install, no network and no credentials: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// Work on a copy, because backup.js writes to and cleans up the data folder beside it
const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-test-'));
for (const file of ['index.js', 'delivery.js', 'backup.js']) fs.copyFileSync(path.join(root, file), path.join(dir, file));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

process.env.DISCORD_TOKEN = 'x';
process.env.DISCORD_CLIENT_ID = 'x';
process.env.DATABASE_URL = 'x';
process.env.GITHUB_TOKEN = 'x';
process.env.GITHUB_REPO = 'owner/repo';
process.env.PORT = '0';
const logs = [];
for (const level of ['log', 'warn', 'error']) console[level] = (...args) => { logs.push(args.join(' ')); };

const MANAGE = 16n;
const chain = () => new Proxy(function () {}, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => '' : () => chain()),
    apply: () => chain(),
    construct: () => chain()
});

const rows = new Map(); // channel_id -> webhook row
const posts = [];       // delivered or attempted webhook calls
const uploads = [];     // files sent to GitHub
const dms = [];         // [userId, text]
const closedDms = new Set();
let respond = () => ({ status: 200 });
let githubUp = true;
let hourlyJob;
let scheduled = 0;
let client;

const db = {
    getChannelWebhook: async (id) => (rows.get(id)?.is_active ? rows.get(id) : null),
    getThreadWebhook: async (threadId, parentId) => {
        const row = rows.get(threadId) || rows.get(parentId);
        return row?.is_active ? row : null;
    },
    setChannelWebhook: async (id, url) => { addWebhook(id, { webhook_url: url }); },
    storeGuild: async () => {},
    recordWebhookSuccess: async (id) => { rows.get(id).failure_count = 0; },
    recordWebhookFailure: async (id, _message, _now, counts) => {
        const row = rows.get(id);
        if (!counts) return { disabled: false, temporary: true };
        if (++row.failure_count < 5) return { disabled: false, failureCount: row.failure_count };
        if (!row.is_active) return { disabled: false, alreadyDisabled: true };
        row.is_active = false;
        return { disabled: true, guildId: 'g1', adminId: row.registered_by_admin_id };
    }
};

const fakes = {
    'discord.js': {
        Client: class extends EventEmitter {
            constructor(options) {
                super();
                client = this;
                this.options = options;
                this.ws = { shards: new FakeCollection() };
                this.user = { id: 'bot', tag: 'bot' };
                this.users = {
                    fetch: async (id) => ({
                        send: async ({ content }) => {
                            if (closedDms.has(id)) throw new Error('Cannot send messages to this user');
                            dms.push([id, content]);
                        }
                    })
                };
                this.guilds = { cache: new Map([['g1', guild]]) };
            }
            async login() {}
        },
        Status: { Ready: 0, Connecting: 1 }, GatewayIntentBits: {}, Partials: {}, ButtonStyle: {}, InteractionResponseFlags: {},
        PermissionFlagsBits: { ManageChannels: MANAGE, Administrator: 8n },
        SlashCommandBuilder: chain(), EmbedBuilder: chain(), ButtonBuilder: chain(), ActionRowBuilder: chain(),
        REST: class { setToken() { return this; } async put() { return []; } },
        Routes: { applicationCommands: () => '' }
    },
    axios: {
        post: async (url, body) => { posts.push({ url, body }); return respond(url); },
        get: async () => { throw new Error('404'); },
        put: async (url, body) => {
            if (!githubUp) throw new Error('GitHub is down');
            uploads.push({ url, text: Buffer.from(body.content, 'base64').toString() });
        }
    },
    'node-cron': { schedule: (_when, job) => { hourlyJob = job; scheduled++; } },
    dotenv: { config: () => {} },
    './database': {
        db,
        initDatabase: async () => {},
        pool: { connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }), end: async () => {} }
    }
};

// discord.js Collections are Maps with array helpers
class FakeCollection extends Map { every(fn) { return [...this.values()].every(fn); } }

const members = new Map(); // userId -> permission bits
const guild = {
    id: 'g1',
    name: 'My server',
    ownerId: 'owner',
    channels: { cache: new Map([['c1', {}]]) },
    members: {
        fetch: async (id) => {
            if (!members.has(id)) throw new Error('Unknown Member');
            return { permissionsIn: () => ({ has: (bit) => (members.get(id) & bit) === bit }) };
        }
    }
};

// Keep the health check handler instead of opening a port
let health;
const http = require('node:http');
http.createServer = (handler) => { health = handler; return { listen: () => {}, close: () => {} }; };
const botStatus = () => {
    let body;
    health({}, { writeHead: (code) => assert.equal(code, 200), end: (text) => { body = JSON.parse(text); } });
    return body.bot;
};

const load = Module._load;
Module._load = (name, ...rest) => fakes[name] || load(name, ...rest);
const { createDeliveryStats, isN8nTestUrl, toProductionUrl, getErrorType } = require(path.join(dir, 'delivery.js'));
require(path.join(dir, 'index.js'));

const PROD = 'https://n8n.example.com/webhook/abc';
const addWebhook = (id, extra = {}) => rows.set(id, {
    channel_id: id, webhook_url: PROD, is_active: true, failure_count: 0, send_bot_messages: false, registered_by_admin_id: 'admin', ...extra
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
const httpError = (status) => () => { throw Object.assign(new Error('failed'), { response: { status, data: {} } }); };

const parent = { id: 'c1', name: 'general', type: 0, isThread: () => false };
const thread = { id: 't1', name: 'a thread', type: 11, parentId: 'c1', parent, isThread: () => true };
let nextId = 100;
const message = (channel, extra = {}) => ({
    id: String(nextId++), channelId: channel.id, channel, content: 'hello', system: false, guild,
    author: { id: 'u1', username: 'user', tag: 'user', bot: false }, ...extra
});
const say = async (channel, extra) => { client.emit('messageCreate', message(channel, extra)); await settle(); };
const metadata = () => JSON.parse(uploads.filter((u) => u.url.endsWith('metadata.json')).at(-1).text);

test.beforeEach(async () => {
    if (!hourlyJob) { client.emit('ready'); await settle(); }
    respond = () => ({ status: 200 });
    githubUp = true;
    await hourlyJob(); // start each test with empty totals
    rows.clear(); members.clear(); closedDms.clear();
    posts.length = uploads.length = dms.length = 0;
});

test('n8n test URLs are recognised and turned into production URLs', () => {
    assert.equal(isN8nTestUrl('https://n8n.example.com/webhook-test/abc'), true);
    assert.equal(isN8nTestUrl('https://n8n.example.com/base/webhook-test/abc?x=1'), true);
    assert.equal(isN8nTestUrl(PROD), false);
    assert.equal(isN8nTestUrl('https://hooks.zapier.com/hooks/catch/1/webhook-tests'), false);
    assert.equal(isN8nTestUrl('https://example.com/hook?next=/webhook-test/'), false);
    assert.equal(isN8nTestUrl('not a url'), false);
    assert.equal(toProductionUrl('https://n8n.example.com/webhook-test/abc?x=1'), 'https://n8n.example.com/webhook/abc?x=1');
});

test('error types never contain free text', () => {
    assert.equal(getErrorType({ response: { status: 404 } }), 'HTTP 404');
    assert.equal(getErrorType({ code: 'ECONNREFUSED' }), 'ECONNREFUSED');
    assert.equal(getErrorType({ code: PROD, message: PROD }), 'OTHER');
});

test('clearing saved totals keeps what arrived during the backup', () => {
    const stats = createDeliveryStats();
    stats.delivered();
    stats.failed({ code: 'ECONNABORTED' });
    const saved = stats.peek();
    stats.delivered();
    stats.failed({ code: 'ECONNABORTED' });
    stats.clear(saved);
    const left = stats.peek();
    assert.deepEqual([left.attempted, left.delivered, left.failed, left.errors], [2, 1, 1, { ECONNABORTED: 1 }]);
    assert.equal(left.since, saved.until);
});

test('channel messages are still forwarded as before', async () => {
    addWebhook('c1');
    await say(parent);
    assert.deepEqual(posts.map((p) => p.body.event_type), ['message_create']);
});

test('thread messages use the parent webhook, and results are recorded on the parent', async () => {
    addWebhook('c1', { failure_count: 3 });
    await say(thread);
    assert.equal(posts[0].body.event_type, 'thread_message');
    assert.equal(posts[0].body.channel.id, 'c1');
    assert.equal(posts[0].body.thread.id, 't1');
    assert.equal(rows.get('c1').failure_count, 0);
});

test('a thread with its own webhook keeps using it, also when it is switched off', async () => {
    addWebhook('c1');
    addWebhook('t1', { webhook_url: 'https://own.example.com/hook' });
    await say(thread);
    assert.deepEqual(posts.map((p) => p.url), ['https://own.example.com/hook']);
    rows.get('t1').is_active = false;
    await say(thread);
    assert.equal(posts.length, 1);
});

test('bot and system messages in a thread never use the parent webhook, but a thread can opt in to bots', async () => {
    addWebhook('c1', { send_bot_messages: true });
    const bot = { author: { id: 'b', username: 'b', tag: 'b', bot: true } };
    await say(thread, bot);
    await say(thread, { system: true });
    assert.equal(posts.length, 0);
    await say(parent, bot);
    assert.equal(posts.length, 1);
    addWebhook('t1');
    await say(thread, bot);
    assert.equal(posts.length, 1);
    rows.get('t1').send_bot_messages = true;
    await say(thread, bot);
    assert.equal(posts.length, 2);
});

test('reactions in threads use the parent webhook', async () => {
    addWebhook('c1');
    const reaction = { message: message(thread), emoji: { id: null, name: '👍', animated: false, toString: () => '👍' } };
    client.emit('messageReactionAdd', reaction, { id: 'u1', username: 'user', bot: false });
    await settle();
    assert.equal(posts[0].body.event_type, 'thread_reaction_add');
});

for (const available of [true, false]) {
    test(`a forum post's first message is forwarded once (starter ${available ? 'available' : 'missing'})`, async () => {
        addWebhook('c1');
        const post = { ...thread, id: 'post1', guild, author: { id: 'u1', username: 'user', tag: 'user' } };
        const first = message(post, { id: 'post1' });
        post.channel = post;
        post.fetchStarterMessage = async () => { if (!available) throw new Error('Unknown Message'); return first; };
        client.emit('threadCreate', post);
        client.emit('messageCreate', first);
        await settle();
        assert.deepEqual(posts.map((p) => p.body.event_type).sort(),
            ['thread_create', available ? 'thread_starter_message' : 'thread_message']);
    });
}

test('/setup refuses an n8n test URL without calling or saving it, and accepts the production one', async () => {
    const replies = [];
    const run = async (url) => {
        client.emit('interactionCreate', {
            isButton: () => false, isChatInputCommand: () => true, commandName: 'setup', channelId: 'c1', guildId: 'g1',
            guild, user: { id: 'admin', tag: 'admin' }, options: { getString: () => url },
            reply: async (r) => { replies.push(r.content); }, editReply: async () => {}
        });
        await settle();
    };
    await run('https://n8n.example.com/webhook-test/abc');
    assert.match(replies[0], /Production URL/);
    assert.ok(replies[0].includes(PROD));
    assert.deepEqual([posts.length, rows.size], [0, 0]);
    await run('https://n8n.example.com/webhook-test/' + 'a'.repeat(3000));
    assert.ok(replies[1].length < 2000);
    await run(PROD);
    assert.deepEqual([posts.length, rows.get('c1').webhook_url], [1, PROD]);
});

test('switching off sends one DM, even when failures overlap, and another after a new switch-off', async () => {
    addWebhook('c1');
    members.set('admin', MANAGE);
    respond = httpError(404);
    for (let i = 0; i < 8; i++) client.emit('messageCreate', message(parent));
    await settle();
    assert.equal(dms.length, 1);
    const [userId, text] = dms[0];
    assert.equal(userId, 'admin');
    assert.match(text, /404/);
    assert.match(text, /`\/setup`/);
    assert.ok(!text.includes(PROD) && text.length < 2000);
    addWebhook('c1');
    for (let i = 0; i < 5; i++) await say(parent);
    assert.equal(dms.length, 2);
});

test('the DM goes to the owner if the admin left, lost access or has DMs closed', async () => {
    respond = httpError(410);
    const cases = [() => {}, () => members.set('admin', 0n), () => { members.set('admin', MANAGE); closedDms.add('admin'); }];
    for (const arrange of cases) {
        members.clear(); closedDms.clear(); dms.length = 0;
        addWebhook('c1');
        arrange();
        for (let i = 0; i < 5; i++) await say(parent);
        assert.deepEqual(dms.map((d) => d[0]), ['owner']);
    }
});

test('nobody reachable: the bot carries on', async () => {
    closedDms.add('owner');
    addWebhook('c1');
    respond = httpError(404);
    for (let i = 0; i < 5; i++) await say(parent);
    assert.equal(dms.length, 0);
    addWebhook('c1');
    respond = () => ({ status: 200 });
    await say(parent);
    assert.equal(rows.get('c1').is_active, true);
});

test('hourly totals land in metadata.json, hold no URL or ID, and survive a failed upload', async () => {
    addWebhook('c1');
    await say(parent);
    respond = httpError(503);
    await say(parent);
    respond = () => { throw Object.assign(new Error(PROD), { code: 'ECONNABORTED' }); };
    await say(parent);

    githubUp = false;
    await hourlyJob();
    githubUp = true;
    await hourlyJob();

    const { delivery, ...counts } = metadata();
    assert.deepEqual([delivery.attempted, delivery.delivered, delivery.failed, delivery.switchedOff], [3, 1, 2, 0]);
    assert.deepEqual(delivery.errors, { 'HTTP 503': 1, ECONNABORTED: 1 });
    assert.deepEqual(Object.keys(counts), ['timestamp', 'webhookCount', 'guildCount', 'adminCount', 'version']);
    assert.ok(!JSON.stringify(delivery).includes('http') && !JSON.stringify(delivery).includes('c1'));

    await hourlyJob();
    assert.equal(metadata().delivery.attempted, 0);
});

test('a manual backup leaves the totals out', async () => {
    const { exportToCSV } = require(path.join(dir, 'backup.js'));
    const backupDir = await exportToCSV();
    assert.equal('delivery' in JSON.parse(fs.readFileSync(path.join(backupDir, 'metadata.json'))), false);
});

test('the bot lets Discord choose the number of shards', () => {
    assert.equal(client.options.shards, 'auto');
});

test('the health page says connected only while every shard is ready', () => {
    client.ws.shards.clear();
    assert.equal(botStatus(), 'connecting');
    client.ws.shards.set(0, { status: 0 }).set(1, { status: 1 });
    assert.equal(botStatus(), 'connecting');
    client.ws.shards.get(1).status = 0;
    assert.equal(botStatus(), 'connected');
});

test('startup work runs once, and reports shards and servers', async () => {
    const lines = () => logs.filter((line) => /^Connected with \d+ shard/.test(line)).length;
    const schedules = scheduled;
    const before = lines();
    client.emit('ready');
    await settle();
    assert.equal(before, 1);
    assert.equal(lines(), 1);
    assert.equal(schedules, 1);
    assert.equal(scheduled, 1);
});
