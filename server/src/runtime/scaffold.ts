import fs from "node:fs";
import path from "node:path";
import { copySigninModule } from "./signin-ipc.js";

const RUNTIME_TEMPLATE_DIR = process.env.APPFORGE_RUNTIME_TEMPLATE || path.resolve("./runtime-template");

/**
 * Copies the starter server.js/public/lib (never node_modules) into a fresh project dir, plus the hub's copy of
 * the AoN Sign-In module in lib/aon-signin (used by lib/auth.js).
 */
export function scaffoldProject(projectDir: string) {
  fs.mkdirSync(projectDir, { recursive: true });
  copyDirExcluding(RUNTIME_TEMPLATE_DIR, projectDir, new Set(["node_modules", "package-lock.json"]));
  copySigninModule(projectDir);
}

/** The auth API version of a project: 2 for apps made since hub 0.2.0 (AoN Sign-In), 1 for older apps. */
export function authVersion(projectDir: string): 1 | 2 {
  try {
    return /appforge-auth:\s*2\b/.test(fs.readFileSync(path.join(projectDir, "lib", "auth.js"), "utf8")) ? 2 : 1;
  } catch {
    return 2;
  }
}

function copyDirExcluding(src: string, dest: string, excluded: Set<string>) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (excluded.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      copyDirExcluding(srcPath, destPath, excluded);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}
