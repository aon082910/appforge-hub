# aon-signin (vendored)

Copy of the Node module from the private repo `aon082910/aon-signin`, AoN Sign-In Spec 2.1.0
(tag `v2.1.0`, commit `b038548`). Files: `node/*.js` (with `sso.js`, `seal.js` and `sso.test.js`), `node/package.json` and
`conformance/cases.json` (as `testdata/cases.json`).

The only change from the tag is the two-line header comment at the top of each `.js` file.
Do not edit the code here. Fix it in aon-signin, then copy the module and `cases.json` in again
together (the tests fail on a `cases.json` from another version).

Where it is used:

- The hub imports it from `server/src/auth/aon-signin.ts` (path `../../lib/aon-signin/index.js`,
  the same from `src/` and `dist/`). Its dependencies (`@node-rs/argon2`, `bcryptjs`) are in
  `server/package.json`.
- Generated apps get a copy of this folder in their own `lib/aon-signin/` when the project is
  made, and again each time the hub starts the app, so it never drifts from this copy.
  `package.json` stays: its `"type": "module"` makes these files ESM inside the CommonJS app.
  Inside the hub, generated apps run under Node's permission model, which blocks native addons,
  so they load only `setup.js`, `net.js`, `session.js` and `limit.js` and ask the hub (over the
  child-process IPC channel) to hash and verify passwords. A downloaded app that runs on its own
  loads `index.js` and needs `@node-rs/argon2` and `bcryptjs` from its `package.json`.
- The hub itself also uses the optional `sso.js` (single sign-on client) and `seal.js` (sealed secrets);
  generated apps do not (`MODULE_FILES` in `server/src/runtime/signin-ipc.ts` lists what they get).
- `npm test` in `server/` runs `signin.test.js` and `sso.test.js` with the shared cases.
