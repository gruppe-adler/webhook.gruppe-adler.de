import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, globalAgent } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';

import app from '../app.mjs';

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

// resolve every host to localhost, so requests to discord.com reach the fake endpoint
globalAgent.options.lookup = (hostname, options, callback) => {
    const address = { address: '127.0.0.1', family: 4 };
    if (options.all) callback(null, [address]);
    else callback(null, address.address, address.family);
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

    const target = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        received.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(targetStatus).end();
    });
    const proxy = createServer(app);

    let targetUrl;
    let proxyUrl;

    before(async () => {
        targetUrl = withHost(await listen(target), 'discord.com');
        proxyUrl = await listen(proxy);
    });

    after(() => Promise.all([close(target), close(proxy)]));

    beforeEach(() => {
        received = [];
        targetStatus = 204;
    });

    const post = (query, payload, headers = {}) => fetch(`${proxyUrl}/github${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: typeof payload === 'string' ? payload : JSON.stringify(payload)
    });

    const urlQuery = url => `?url=${encodeURIComponent(url)}`;

    it('forwards events of public repositories', async () => {
        const payload = { action: 'opened', repository: { name: 'foo', private: false } };
        const res = await post(urlQuery(new URL('/api/webhooks/01/02/github', targetUrl)), payload);

        assert.equal(res.status, 204);
        assert.equal(received.length, 1);
        assert.equal(received[0].method, 'POST');
        assert.equal(received[0].url, '/api/webhooks/01/02/github');
        assert.equal(received[0].headers['content-type'], 'application/json');
        assert.deepEqual(JSON.parse(received[0].body), payload);
    });

    it('forwards events without a repository', async () => {
        const res = await post(urlQuery(targetUrl), { zen: 'Keep it logically awesome.' });

        assert.equal(res.status, 204);
        assert.equal(received.length, 1);
    });

    it('discards events of private repositories', async () => {
        const res = await post(urlQuery(targetUrl), { repository: { private: true } });

        assert.equal(res.status, 202);
        assert.equal(received.length, 0);
    });

    it('only passes on custom headers', async () => {
        await post(urlQuery(targetUrl), {}, { 'X-GitHub-Event': 'push', 'Authorization': 'secret' });

        assert.equal(received[0].headers['x-github-event'], 'push');
        assert.equal(received[0].headers.authorization, undefined);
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
            const res = await post(urlQuery(withHost(targetUrl, host)), {});

            assert.equal(res.status, 204);
            assert.equal(received.length, 1);
        });
    }

    for (const host of ['127.0.0.1', 'example.com', 'notdiscord.com', 'discord.com.example.com']) {
        it(`responds with 400 if the url points to ${host}`, async () => {
            const res = await post(urlQuery(withHost(targetUrl, host)), {});

            assert.equal(res.status, 400);
            assert.match((await res.json()).error, /Discord/);
            assert.equal(received.length, 0);
        });
    }

    it('does not mistake credentials in the url for the host', async () => {
        const res = await post(urlQuery('http://discord.com@127.0.0.1/'), {});

        assert.equal(res.status, 400);
    });

    it('responds with 400 if the body is malformed JSON', async () => {
        const res = await post(urlQuery(targetUrl), '{');

        assert.equal(res.status, 400);
        assert.equal(received.length, 0);
    });

    it('responds with 400 if the body is not JSON', async () => {
        const res = await post(urlQuery(targetUrl), 'payload=foo', {
            'Content-Type': 'application/x-www-form-urlencoded'
        });

        assert.equal(res.status, 400);
        assert.equal(received.length, 0);
    });

    it('responds with 502 and logs the payload if the endpoint returns an error', async t => {
        const log = t.mock.method(console, 'log', () => {});
        const error = t.mock.method(console, 'error', () => {});
        targetStatus = 500;
        const res = await post(urlQuery(targetUrl), { foo: 'bar' });

        assert.equal(res.status, 502);
        assert.equal(error.mock.callCount(), 1);
        assert.ok(log.mock.calls.some(({ arguments: [line] }) => line === '{"foo":"bar"}'));
    });

    it('responds with 502 if the endpoint is unreachable', async t => {
        t.mock.method(console, 'error', () => {});
        const unused = createServer();
        const unusedUrl = withHost(await listen(unused), 'discord.com');
        await close(unused);

        const res = await post(urlQuery(unusedUrl), {});

        assert.equal(res.status, 502);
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
