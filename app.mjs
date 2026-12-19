import { inspect } from 'node:util';

import express from 'express';
import morgan from 'morgan';
import fetch, { Request } from 'node-fetch';
import bodyParser from 'body-parser';
import { rateLimit } from 'express-rate-limit';

const { json } = bodyParser;

// subdomains are allowed as well, because the PTB and Canary clients
// create webhook urls like https://canary.discord.com/api/webhooks/...
const ALLOWED_HOSTS = ['discord.com', 'discordapp.com'];

const isAllowedHost = hostname => ALLOWED_HOSTS.some(
    host => hostname === host || hostname.endsWith(`.${host}`)
);

// captures the token, which has to be kept out of the logs
const WEBHOOK_PATH = /^\/api\/(?:v\d+\/)?webhooks\/\d+\/([\w-]+)(?:\/|$)/;

/**
 * Returns the token of a Discord webhook url or null, if it isn't one.
 */
const getWebhookToken = url => {
    if (url.protocol !== 'https:' || url.port !== '') return null;
    if (url.username !== '' || url.password !== '') return null;
    if (!isAllowedHost(url.hostname)) return null;

    return WEBHOOK_PATH.exec(url.pathname)?.[1] ?? null;
};

const app = express();

app.set('trust proxy', 1);

// same as the "tiny" format, but without the query, because it includes the webhook token
morgan.token('path', req => req.originalUrl.split('?', 1)[0]);
app.use(morgan(':method :path :status :res[content-length] - :response-time ms'));

// has to come before the body parser, so bodies of rate limited clients aren't parsed
app.use(rateLimit({
    windowMs: 5 * 60 * 1000, // 5 minutes
    limit: 100
}));
app.use(json({ limit: '5mb' }));

app.post('/github', async (req, res) => {
    if (req.query.url === undefined) {
        res.status(400).json({ error: 'Query "url" expected.' });
        return;
    }

    if (typeof req.query.url !==  'string') {
        res.status(400).json({ error: 'Query "url" should be only one string.' });
        return;
    }

    let url;
    try {
        url = new URL(req.query.url);
    } catch (err) {
        res.status(400).json({ error: 'Query "url" should be a valid url.' });
        return;
    }

    const token = getWebhookToken(url);
    if (token === null) {
        res.status(400).json({ error: 'Query "url" should be a Discord webhook url.' });
        return;
    }

    const payload = req.body;
    if (typeof payload !== 'object') {
        res.status(400).json({ error: 'Couldn\'t parse request body.' });
        return;
    }

    if (payload.repository?.private === true) {
        res.status(202).end();
        return;
    }

    // collect all GitHub headers so we can pass them on the
    // webhook request
    const customHeaders = {};
    for (const h in req.headers) {
        // skip all other headers (e.g. X-Forwarded-For, which includes the ip of the sender)
        if (!h.toLowerCase().startsWith('x-github-')) continue;
        customHeaders[h] = req.get(h);
    }

    const request = new Request(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Accept': '*/*',
            ...customHeaders
        },
        body: JSON.stringify(payload),
        // Redirects could lead to other hosts than Discord. Following them also
        // crashes node-fetch 3, if fetch is called with a Request.
        redirect: 'manual'
    })

    // the token is not only part of the url, but also of error messages and the
    // payload of ping events
    const redact = text => text.replaceAll(token, '[redacted]');

    try {
        const response = await fetch(request);

        if (!response.ok) {
            console.error(`Received non-ok response from endpoint.`);
            console.log(redact(`\nRequest URL: ${request.url}`));
            console.log('\nRequest-Headers:');
            for (const header of request.headers) {
                console.log(redact(`${header[0]}: ${header[1]}`));
            }

            console.log('\nRequest Payload:');
            console.log(redact(await request.text()));

            console.log('\nResponse Headers:');
            for (const header of response.headers) {
                console.log(redact(`${header[0]}: ${header[1]}`));
            }

            console.log('\nResponse Payload:');
            console.log(redact(await response.text()));

            res.status(502).end();
            return;
        }

        res.status(204).end();
    } catch (err) {
        console.error(redact(inspect(err)));
        res.status(502).end();
        return;
    }

});

export default app;
