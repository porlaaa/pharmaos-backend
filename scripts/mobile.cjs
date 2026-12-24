// Optional private HTTPS listener. Only the compiled app and /api/v1 share this origin.
const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const { isIPv4 } = require("node:net");
const { X509Certificate } = require("node:crypto");
const express = require("express");
async function mobile(app, { host, cert, key, port = 8443 }) {
  if (
    !isIPv4(host) ||
    !/^(127\.0\.0\.1$|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(host)
  )
    throw Error("Private IPv4 required");
  const root = path.resolve(__dirname, "../../frontend/dist");
  fs.accessSync(path.join(root, "index.html"));
  const chain = fs.readFileSync(cert);
  const x = new X509Certificate(chain);
  if (
    !x.checkIP(host) ||
    Date.now() > Date.parse(x.validTo) ||
    Date.now() < Date.parse(x.validFrom)
  )
    throw Error("Certificate does not match this IP or date");
  const web = express();
  web.disable("x-powered-by");
  web.use((req, res, next) => {
    if (req.hostname !== host) return res.sendStatus(421);
    res.setHeader("Permissions-Policy", "camera=(self), microphone=()");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
    if (req.path.startsWith("/api/v1/"))
      return app.getHttpAdapter().getInstance()(req, res);
    next();
  });
  web.use(express.static(root, { index: false, cacheControl: false }));
  web.get(/.*/, (_, res) => res.sendFile(path.join(root, "index.html")));
  const server = https.createServer(
    { cert: chain, key: fs.readFileSync(key), minVersion: "TLSv1.2" },
    web,
  );
  await new Promise((ok, no) => {
    server.once("error", no);
    server.listen(port, host, ok);
  });
  return server;
}
module.exports = { mobile };
