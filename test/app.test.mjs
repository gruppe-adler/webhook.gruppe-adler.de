import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { globalAgent } from 'node:https';
import { connect } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';

import app from '../app.mjs';

const TOKEN = 'sEcReT-webhook_token';
const WEBHOOK_URL = `https://discord.com/api/webhooks/01/${TOKEN}/github`;

const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
};

const close = server => {
    server.closeAllConnections();
    server.close();
    return once(server, 'close');
};

const withHost = (url, hostname) => {
    const result = new URL(url);
    result.hostname = hostname;
    return result.href;
};

describe('POST /github', () => {
    // requests the fake Discord endpoint received
    let received = [];
    let targetStatus = 204;
    let targetHeaders = {};

    const target = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        received.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(targetStatus, targetHeaders).end();
    });
    const proxy = createServer(app);

    let proxyUrl;

    before(async () => {
        await listen(target);
        // connect every https request to the fake endpoint (without TLS) instead of the actual host
        globalAgent.createConnection = () => connect(target.address().port, '127.0.0.1');
        proxyUrl = await listen(proxy);
    });

    after(() => Promise.all([close(target), close(proxy)]));

    beforeEach(() => {
        received = [];
        targetStatus = 204;
        targetHeaders = {};
    });

    const post = (query, payload, headers = {}) => fetch(`${proxyUrl}/github${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: typeof payload === 'string' ? payload : JSON.stringify(payload)
    });

    const urlQuery = url => `?url=${encodeURIComponent(url)}`;

    const useUnreachableEndpoint = async t => {
        const unused = createServer();
        await listen(unused);
        const { port } = unused.address();
        await close(unused);

        globalAgent.destroy(); // don't reuse open connections
        t.mock.method(globalAgent, 'createConnection', () => connect(port, '127.0.0.1'));
    };

    it('forwards events of public repositories', async () => {
        const payload = { action: 'opened', repository: { name: 'foo', private: false } };
        const res = await post(urlQuery(WEBHOOK_URL), payload);

        assert.equal(res.status, 204);
        assert.equal(received.length, 1);
        assert.equal(received[0].method, 'POST');
        assert.equal(received[0].url, `/api/webhooks/01/${TOKEN}/github`);
        assert.equal(received[0].headers.host, 'discord.com');
        assert.equal(received[0].headers['content-type'], 'application/json');
        assert.deepEqual(JSON.parse(received[0].body), payload);
    });

    it('forwards events without a repository', async () => {
        const res = await post(urlQuery(WEBHOOK_URL), { zen: 'Keep it logically awesome.' });

        assert.equal(res.status, 204);
        assert.equal(received.length, 1);
    });

    it('discards events of private repositories', async () => {
        const res = await post(urlQuery(WEBHOOK_URL), { repository: { private: true } });

        assert.equal(res.status, 202);
        assert.equal(received.length, 0);
    });

    it('forwards events with repository set to null', async () => {
        const res = await post(urlQuery(WEBHOOK_URL), { repository: null });

        assert.equal(res.status, 204);
        assert.equal(received.length, 1);
    });

    it('forwards large events', async () => {
        const payload = { foo: 'x'.repeat(4 * 1024 * 1024) };
        const res = await post(urlQuery(WEBHOOK_URL), payload);

        assert.equal(res.status, 204);
        assert.deepEqual(JSON.parse(received[0].body), payload);
    });

    it('only passes on GitHub headers', async () => {
        await post(urlQuery(WEBHOOK_URL), {}, {
            'X-GitHub-Event': 'push',
            'X-Hub-Signature-256': 'sha256=foo',
            'X-Forwarded-For': '192.0.2.3',
            'Authorization': 'secret'
        });

        assert.equal(received[0].headers['x-github-event'], 'push');
        for (const header of ['x-hub-signature-256', 'x-forwarded-for', 'authorization']) {
            assert.equal(received[0].headers[header], undefined);
        }
    });

    for (const [name, query] of [
        ['missing', ''],
        ['given more than once', '?url=http://a.test&url=http://b.test'],
        ['not a valid url', '?url=foo']
    ]) {
        it(`responds with 400 if the url is ${name}`, async () => {
            const res = await post(query, {});

            assert.equal(res.status, 400);
            assert.match((await res.json()).error, /^Query "url"/);
        });
    }

    for (const host of ['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com']) {
        it(`forwards to ${host}`, async () => {
            const res = await post(urlQuery(withHost(WEBHOOK_URL, host)), {});

            assert.equal(res.status, 204);
            assert.equal(received.length, 1);
        });
    }

    for (const host of ['127.0.0.1', 'example.com', 'notdiscord.com', 'discord.com.example.com']) {
        it(`responds with 400 if the url points to ${host}`, async () => {
            const res = await post(urlQuery(withHost(WEBHOOK_URL, host)), {});

            assert.equal(res.status, 400);
            assert.match((await res.json()).error, /Discord/);
            assert.equal(received.length, 0);
        });
    }

    for (const url of [
        WEBHOOK_URL.replace('https:', 'http:'),
        WEBHOOK_URL.replace('discord.com', 'discord.com:8443'),
        WEBHOOK_URL.replace('discord.com', 'user:password@discord.com'),
        WEBHOOK_URL.replace('discord.com', 'discord.com@127.0.0.1'),
        'https://discord.com/',
        'https://discord.com/api/webhooks/01',
        'https://discord.com/api/webhooks/01/02/../../../v10/users/@me'
    ]) {
        it(`responds with 400 if the url is ${url}`, async () => {
            const res = await post(urlQuery(url), {});

            assert.equal(res.status, 400);
            assert.match((await res.json()).error, /Discord/);
            assert.equal(received.length, 0);
        });
    }

    it('accepts webhook urls with an api version', async () => {
        const res = await post(urlQuery(WEBHOOK_URL.replace('/api/', '/api/v10/')), {});

        assert.equal(res.status, 204);
        assert.equal(received.length, 1);
    });

    for (const status of [301, 302, 303, 307, 308]) {
        it(`responds with 502 and does not follow redirects with status ${status}`, async t => {
            t.mock.method(console, 'log', () => {});
            t.mock.method(console, 'error', () => {});
            targetStatus = status;
            targetHeaders = { Location: `${proxyUrl}/internal` };
            const res = await post(urlQuery(WEBHOOK_URL), {});

            assert.equal(res.status, 502);
            assert.equal(received.length, 1);
        });
    }

    it('responds with 400 if the body is malformed JSON', async () => {
        const res = await post(urlQuery(WEBHOOK_URL), '{');

        assert.equal(res.status, 400);
        assert.equal(received.length, 0);
    });

    it('responds with 400 if the body is not JSON', async () => {
        const res = await post(urlQuery(WEBHOOK_URL), 'payload=foo', {
            'Content-Type': 'application/x-www-form-urlencoded'
        });

        assert.equal(res.status, 400);
        assert.equal(received.length, 0);
    });

    it('responds with 502 and logs the payload if the endpoint returns an error', async t => {
        const log = t.mock.method(console, 'log', () => {});
        const error = t.mock.method(console, 'error', () => {});
        targetStatus = 500;
        const res = await post(urlQuery(WEBHOOK_URL), { foo: 'bar' });

        assert.equal(res.status, 502);
        assert.equal(error.mock.callCount(), 1);
        assert.ok(log.mock.calls.some(({ arguments: [line] }) => line === '{"foo":"bar"}'));
    });

    it('responds with 502 if the endpoint is unreachable', async t => {
        t.mock.method(console, 'error', () => {});
        await useUnreachableEndpoint(t);

        const res = await post(urlQuery(WEBHOOK_URL), {});

        assert.equal(res.status, 502);
    });

    it('does not log the webhook token', async t => {
        const lines = [];
        t.mock.method(console, 'log', line => lines.push(line));
        t.mock.method(console, 'error', line => lines.push(line));
        // pass everything on, because the test runner reports its results (as buffers) via stdout as well
        const write = process.stdout.write.bind(process.stdout);
        t.mock.method(process.stdout, 'write', (chunk, ...args) => {
            if (typeof chunk === 'string') lines.push(chunk);
            return write(chunk, ...args);
        });
        // ping events include the url of the GitHub webhook
        const payload = { hook: { config: { url: `${proxyUrl}/github${urlQuery(WEBHOOK_URL)}` } } };

        targetStatus = 302;
        targetHeaders = { Location: WEBHOOK_URL };
        await post(urlQuery(WEBHOOK_URL), payload);
        await useUnreachableEndpoint(t);
        await post(urlQuery(WEBHOOK_URL), payload);
        t.mock.restoreAll();

        const output = lines.join('\n');
        assert.match(output, /Request URL: .*\[redacted\]/);
        assert.match(output, /location: .*\[redacted\]/);
        assert.match(output, /FetchError: .*\[redacted\]/);
        assert.match(output, /POST \/github 502/);
        assert.ok(!output.includes(TOKEN));
    });

    it('rate limits each client to 100 requests', async () => {
        // own client ip, so this does not affect the other tests
        const headers = { 'X-Forwarded-For': '192.0.2.1' };

        for (let i = 0; i < 100; i++) {
            assert.equal((await post('', {}, headers)).status, 400);
        }

        assert.equal((await post('', {}, headers)).status, 429);
        assert.equal((await post('', {}, { 'X-Forwarded-For': '192.0.2.2' })).status, 400);
    });
});
