import app from './app.mjs';

const {
    PORT = '80'
} = process.env;

const server = app.listen(PORT, err => {
    // Express 5 passes listen errors (e.g. EADDRINUSE) to this callback instead of throwing
    if (err) throw err;

    console.log(`listening on http://127.0.0.1:${PORT}`)
});

// Node.js ignores these signals when running as PID 1 in a container, unless they are handled.
// Finish open requests before exiting.
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
        console.log(`received ${signal}, shutting down`);
        server.close();
    });
}
