// The vanna-secrets service: copies the keys from Secret Manager to files only the vanna user can read.
// /etc/vanna/keypair.json is the key the VM signs with: on the fork the admin's, which also posts the prices; on mainnet
// the keeper's own. /etc/vanna/vanna.env holds the rest.
import fs from "node:fs";

const DIR = "/etc/vanna";
const METADATA = "http://metadata.google.internal/computeMetadata/v1";
// Setting name, then the secret it is stored as (the same list as in gcp.sh).
const SETTINGS = {
  CG_KEY: "vanna-cg-key",
  CG_PLAN: "vanna-cg-plan",
  RPC_URL: "vanna-rpc-url",
  PYTH_API_KEY: "vanna-pyth-api-key",
  KEEPER_WEBHOOK_URL: "vanna-webhook-url",
};

async function metadata(path) {
  const res = await fetch(`${METADATA}/${path}`, { headers: { "Metadata-Flavor": "Google" } });
  if (!res.ok) throw new Error(`metadata ${path}: HTTP ${res.status}`);
  return res.text();
}

const project = await metadata("project/project-id");
const { access_token: token } = JSON.parse(await metadata("instance/service-accounts/default/token"));

/** The latest version of a secret, or undefined when there is none this VM may read. */
async function secret(name) {
  const url = `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${name}/versions/latest:access`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  // Secret Manager answers 403, not 404, for a secret that does not exist when the VM may read only named ones.
  if (res.status === 404 || res.status === 403) return undefined;
  if (!res.ok) throw new Error(`secret ${name}: HTTP ${res.status}`);
  return Buffer.from((await res.json()).payload.data, "base64").toString("utf8");
}

const { uid, gid } = fs.statSync("/var/lib/vanna");
function write(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chownSync(tmp, uid, gid);
  fs.renameSync(tmp, file);
}

const keypair = await secret("vanna-keypair");
if (!keypair) throw new Error("the VM cannot read secret vanna-keypair: run ./deploy/gcp/gcp.sh create");
write(`${DIR}/keypair.json`, keypair);

const lines = [`ANCHOR_WALLET=${DIR}/keypair.json`, `KEEPER_KEYPAIR=${DIR}/keypair.json`];
const missing = [];
for (const [name, id] of Object.entries(SETTINGS)) {
  const value = (await secret(id))?.trim();
  if (value) lines.push(`${name}="${value.replace(/[\\"]/g, "\\$&")}"`);
  else missing.push(name);
}
write(`${DIR}/vanna.env`, `${lines.join("\n")}\n`);
console.log(`wrote ${DIR}/keypair.json and ${DIR}/vanna.env${missing.length ? `; not set: ${missing.join(", ")}` : ""}`);
