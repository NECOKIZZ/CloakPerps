/**
 * Copies what the app serves as static files: the circuits' wasm and proving keys (keys/) and the
 * testnet deployment, into app/public. Run before `npm run app` or `npm run app:build`.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
for (const c of ["open", "own", "claim", "spend"]) {
  const from = join(ROOT, "keys", c);
  const to = join(ROOT, "app", "public", "circuits", c);
  mkdirSync(join(to, `${c}_js`), { recursive: true });
  copyFileSync(join(from, `${c}.zkey`), join(to, `${c}.zkey`));
  copyFileSync(join(from, `${c}_js`, `${c}.wasm`), join(to, `${c}_js`, `${c}.wasm`));
}
const dep = join(ROOT, "deployments", "elysium-testnet.json");
if (existsSync(dep)) copyFileSync(dep, join(ROOT, "app", "public", "deployment.json"));
console.log(existsSync(dep) ? "circuits and the testnet deployment copied" : "circuits copied; no testnet deployment yet (trading shows as not deployed)");
