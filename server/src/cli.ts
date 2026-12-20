#!/usr/bin/env node
// AppForge Hub commands run on the machine itself (AoN Sign-In S-SETUP-7).
//
//   Docker / Unraid:  docker exec <container> /entrypoint.sh node dist/cli.js reset-password [username]
//   From source:      cd server && npx tsx src/cli.ts reset-password [username]
//
// reset-password clears the account's password and ends all of its sessions. It also removes the account's
// second step (authenticator secret and backup codes) and its single sign-on link (AoN Sign-In S-SETUP-7). It cannot print a setup code:
// the code lives only in the running server's memory. The server notices the cleared password (on its next
// health check or sign-in page request) and prints a new setup code to its log.
// Without a username it resets the first admin account.
import fs from "node:fs";
import path from "node:path";

function usage(): never {
  console.log("Usage: node dist/cli.js reset-password [username]");
  process.exit(2);
}

// `docker exec` runs as root unless it goes through /entrypoint.sh. Become the owner of the database first,
// so any file SQLite creates (the -wal and -shm files) stays writable for the server (PUID:PGID).
function dropRoot() {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  const dataDir = path.resolve(process.env.APPFORGE_DATA_DIR || "./data");
  let st: fs.Stats;
  try {
    st = fs.statSync(path.join(dataDir, "appforge.db"));
  } catch {
    return;
  }
  if (st.uid === 0) return;
  process.setgid!(st.gid);
  process.setuid!(st.uid);
}

async function resetPassword(username: string | undefined) {
  const { db } = await import("./db/index.js");
  const user = (
    username
      ? db.prepare("SELECT id, username FROM users WHERE username = ?").get(username)
      : db.prepare("SELECT id, username FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get()
  ) as { id: number; username: string } | undefined;
  if (!user) {
    console.error(username ? `No account named "${username}".` : "No admin account found.");
    process.exit(1);
  }
  db.exec("BEGIN");
  try {
    db.prepare(
      `UPDATE users SET password_hash = '', totp_secret = NULL, totp_pending = NULL, totp_last_step = 0,
              backup_codes = NULL, oidc_key = NULL
        WHERE id = ?`
    ).run(user.id);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  console.log(`The password of "${user.username}" is cleared, its second step and single sign-on link are removed,`);
  console.log("and its sessions are ended.");
  console.log("The server log shows a new setup code within a minute (Unraid: Docker > AppForgeHub > Logs).");
  console.log("Open the hub from your local network and enter the username, the code and a new password.");
}

const [cmd, arg] = process.argv.slice(2);
if (cmd !== "reset-password") usage();
dropRoot();
await resetPassword(arg);
