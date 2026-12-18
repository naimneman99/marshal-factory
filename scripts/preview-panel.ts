import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { connect as connectTls } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv, promisify } from "node:util";
import { Client } from "pg";
import { liveEnvFile } from "../lib/factory-root";
import { createNeonBranch, projectId } from "../lib/neon-branch";
import { branchServices, previewEnv } from "../lib/preview-env";

// Runs the panel on a throwaway branch of production, signed in as a test owner that exists only
// there. Neon Auth and Realtime are configured with `--branch <preview branch>` only; main is never named.

const exec = promisify(execFile);
const project = projectId();
const neon = async (...args: string[]) => (await exec("neon", [...args, "--project-id", project])).stdout;

const envFile = liveEnvFile();
if (!existsSync(envFile)) throw new Error(`${envFile} is missing; the preview reads the service secrets a branch does not replace from it`);
const base = { ...parseEnv(readFileSync(envFile, "utf8")), ...process.env };

const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
const probe = createServer();
const port = await listen(probe);
probe.close();
const origin = `http://localhost:${port}`;

/**
 * The factory's `playwright` browser reaches localhost only, so the panel's realtime socket goes to
 * a local relay that forwards the upgrade to the branch's realtime host with its own Host header.
 */
async function relayRealtime(target: URL) {
  const relay = createHttpServer((_, res) => res.writeHead(404).end());
  relay.on("upgrade", (req, socket, head) => {
    const upstream = connectTls({ host: target.hostname, port: 443, servername: target.hostname }, () => {
      const headers = Object.entries(req.headers).flatMap(([name, value]) =>
        name === "host" ? [] : [value].flat().map((v) => `${name}: ${v}`),
      );
      upstream.write([`${req.method} ${req.url} HTTP/1.1`, `host: ${target.host}`, ...headers, "", ""].join("\r\n"));
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on("error", close);
    socket.on("error", close);
  });
  relay.unref();
  return `ws://localhost:${await listen(relay)}/`;
}

const branch = await createNeonBranch("preview-panel");
const email = `preview-owner-${randomBytes(4).toString("hex")}@example.com`;
const password = randomBytes(18).toString("base64url");

let env: Record<string, string | undefined>;
try {
  // `neon env pull` is how the CLI reports a branch's own auth and realtime URLs; it writes a file.
  const dir = mkdtempSync(join(tmpdir(), "preview-panel-"));
  try {
    const vars = Object.keys(branchServices.shape).join(",");
    await exec("neon", ["env", "pull", "--branch", branch.id, "--project-id", project, "--file", "branch.env", "-e", vars], { cwd: dir });
    const services = branchServices.parse(parseEnv(readFileSync(join(dir, "branch.env"), "utf8")));
    env = previewEnv(base, branch.env, services, email, await relayRealtime(new URL(services.NEON_REALTIME_URL)));
    // A branch copies main's realtime origins, which lack this port; the policy names only this branch.
    // Realtime alone: `auth: true` keeps the branch's Neon Auth, and no function is deployed to it.
    writeFileSync(join(dir, "neon.ts"), `export default ${JSON.stringify({ auth: true, preview: { realtime: { allowedOrigins: [origin] } } })};\n`);
    await neon("config", "apply", "--branch", branch.id, "--config", join(dir, "neon.ts"), "--yes", "--no-env-pull");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  await neon(
    "neon-auth", "config", "email-password", "update", "--branch", branch.id,
    "--enabled", "--disable-sign-up", "false", "--require-email-verification", "false",
    "--send-verification-email-on-sign-up", "false", "--send-verification-email-on-sign-in", "false",
  );
  await neon("neon-auth", "domain", "add", origin, "--branch", branch.id);
  const signUp = await fetch(`${env.NEON_AUTH_BASE_URL}/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, password, name: "Preview owner" }),
  });
  if (!signUp.ok) throw new Error(`signing up the test owner failed: ${signUp.status} ${await signUp.text()}`);
  // isOwner wants a proven inbox; this one has none, so it is marked verified on the branch alone.
  const db = new Client({ connectionString: branch.env.DATABASE_URL_UNPOOLED.replace("sslmode=require", "sslmode=verify-full") });
  await db.connect();
  try {
    const { rowCount } = await db.query(`update neon_auth."user" set "emailVerified" = true where email = $1`, [email]);
    if (rowCount !== 1) throw new Error("the test owner is not in the branch's neon_auth.user");
  } finally {
    await db.end();
  }
} catch (error) {
  await branch.remove();
  throw error;
}

// Its own process group, so stopping it stops the workers next dev forks too.
const server: ChildProcess = spawn(join(import.meta.dirname, "../node_modules/.bin/next"), ["dev", "-H", "127.0.0.1", "-p", String(port)], {
  // Next types NODE_ENV as required; next dev sets it itself.
  env: env as NodeJS.ProcessEnv,
  stdio: "inherit",
  detached: true,
});
const stopServer = () => {
  if (server.exitCode === null && server.pid) process.kill(-server.pid, "SIGTERM");
};
// createNeonBranch's own handlers delete the branch and exit 130 after these run.
process.once("SIGINT", stopServer);
process.once("SIGTERM", stopServer);
process.once("exit", stopServer);

console.log(
  [
    "",
    "Preview panel (stop with SIGINT or SIGTERM; the branch is deleted then)",
    `  url       ${origin}`,
    `  email     ${email}`,
    `  password  ${password}`,
    `  branch    ${branch.id} (${branch.name})`,
    `  DATABASE_URL ${branch.env.DATABASE_URL}`,
    `  pid       ${process.pid}`,
    "",
  ].join("\n"),
);

server.on("exit", (code) => {
  void branch.remove().finally(() => process.exit(code ?? 1));
});
