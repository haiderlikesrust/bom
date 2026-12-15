/**
 * Runs before the server starts (deploy/start.sh). Copies this build's hashed scripts, styles and fonts
 * into STATIC_DIR. With a Dokploy volume mounted there, earlier builds' files stay as well, so a page
 * opened just before an update can still fetch its scripts from the new server. Files that no build
 * has shipped for 30 days are removed, except the files of the build before this one: pages opened
 * on it may still be loading their scripts, however long ago it was deployed.
 */
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

const FROM = join(process.env.WEB_DIST ?? "web/dist", "assets");
const TO = process.env.STATIC_DIR ?? "static/assets";
const MAX_AGE_MS = 30 * 86_400_000;
const files = async (dir) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));

const now = new Date();
let added = 0, removed = 0;
await mkdir(TO, { recursive: true });
// What the last build shipped, written by that build's run of this script.
const MANIFEST = join(TO, ".current-build.json");
const previous = new Set(await readFile(MANIFEST, "utf8").then((t) => JSON.parse(t), () => []));
const current = [];
for (const source of await files(FROM)) {
  const target = join(TO, relative(FROM, source));
  current.push(relative(FROM, source));
  // Already there from an earlier build: mark it as in use again.
  if (await utimes(target, now, now).then(() => true, () => false)) continue;
  // Copy then rename, so a server reading the folder never sees half a file.
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, `${target}.${process.pid}.tmp`);
  await rename(`${target}.${process.pid}.tmp`, target);
  added++;
}
for (const file of await files(TO)) {
  const name = relative(TO, file);
  if (file === MANIFEST || previous.has(name) || current.includes(name)) continue;
  const age = now.getTime() - (await stat(file).catch(() => ({ mtimeMs: now.getTime() }))).mtimeMs;
  if (age > MAX_AGE_MS) { await rm(file, { force: true }); removed++; }
}
if (current.length) await writeFile(MANIFEST, JSON.stringify(current));
console.log(`[static] ${added} files added, ${removed} older than 30 days removed`);
