// Default starter server for a new AppForge app. The AI generator overwrites
// this file (and adds others) based on the app description, but keeps this
// require('./lib/db') / require('./lib/auth') / express shape.
const express = require("express");
const path = require("path");
const auth = require("./lib/auth");

const app = express();
app.use(express.json());
auth.install(app); // sign-in (AoN Sign-In Spec): /signin page, /api/auth/*, req.user

app.get("/api/health", (req, res) => res.json({ ok: true }));
app.get("/api/whoami", auth.requireAuth, (req, res) => res.json({ username: req.user.username }));

app.use(express.static(path.join(__dirname, "public")));

const port = process.env.PORT || 4100;
app.listen(port, () => console.log(`app listening on ${port}`));
