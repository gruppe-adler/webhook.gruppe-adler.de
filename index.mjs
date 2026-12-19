import app from './app.mjs';

const {
    PORT = '80'
} = process.env;

app.listen(PORT, err => {
    // Express 5 passes listen errors (e.g. EADDRINUSE) to this callback instead of throwing
    if (err) throw err;

    console.log(`listening on http://127.0.0.1:${PORT}`)
});
