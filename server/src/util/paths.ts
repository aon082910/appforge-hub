import path from "node:path";

// Always resolve to an absolute path -- downstream path-traversal checks
// compare against path.resolve(dir), which silently never matches if DATA_DIR
// (and everything built from it) is left relative.
export const DATA_DIR = path.resolve(process.env.APPFORGE_DATA_DIR || "./data");
export const PROJECTS_DIR = path.join(DATA_DIR, "projects");

/** Project ids are made by nanoid: letters, digits, "_" and "-". Anything else (".." or a path) is refused. */
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;
export function isValidProjectId(id: unknown): id is string {
  return typeof id === "string" && PROJECT_ID.test(id);
}

export function projectDir(id: string): string {
  if (!isValidProjectId(id)) throw Object.assign(new Error("Invalid project id"), { statusCode: 400 });
  return path.join(PROJECTS_DIR, id);
}

/** True if `target` resolves to a path inside `dir` (not just prefix-matching, e.g. /data/abc vs /data/abcxyz). */
export function isInside(dir: string, target: string): boolean {
  const resolvedDir = path.resolve(dir);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget === resolvedDir || resolvedTarget.startsWith(resolvedDir + path.sep);
}
