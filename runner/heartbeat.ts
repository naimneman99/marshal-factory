import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { cpus, homedir, hostname, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { machines } from "../db/schema";
import type { Activity } from "../lib/activity";
import { loadConfig } from "../lib/config";
import { UNKNOWN, type Heartbeat, type Inventory } from "../lib/machine";
import { sandboxReadiness } from "../lib/sandbox";
import { connectStatus, readHarnesses, readProjects, readT3Runtime } from "../lib/t3-state";
import { vapidFromEnv } from "../lib/web-push";
import { newestMigration, versionGate } from "../lib/version";
import { baseImageBuild } from "./base-image";
import { planUsageCollector } from "./plan-usage";
import { errorDetail } from "../lib/error-detail";
import { withTimeout } from "./queue";

const run = promisify(execFile);
const RUNNER_DIR = join(import.meta.dirname, "..");
const text = async (cmd: string, args: string[], cwd?: string) =>
  (await run(cmd, args, { cwd, timeout: 5_000, maxBuffer: 1024 * 1024 })).stdout;

export type Machine = { id: string; name: string; idFrom: "config" | "ioreg" | "machine-id" | "hostname" };

/** The Mac's IOPlatformUUID, or on Linux the id systemd keeps in /etc/machine-id; undefined when it can't be read. */
async function hardwareId(platform: NodeJS.Platform, machineIdPath: string): Promise<Pick<Machine, "id" | "idFrom"> | undefined> {
  if (platform === "linux") {
    const id = await readFile(machineIdPath, "utf8").then((out) => out.trim(), () => "");
    return id ? { id, idFrom: "machine-id" } : undefined;
  }
  const uuid = await text("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]).then(
    (out) => /"IOPlatformUUID" = "([^"]+)"/.exec(out)?.[1],
    () => undefined,
  );
  return uuid ? { id: uuid, idFrom: "ioreg" } : undefined;
}

/** Falls back to the host name when the hardware id can't be read, so the runner starts instead of crash-looping under its service manager. */
export async function identify(override?: string, { platform = process.platform, machineIdPath = "/etc/machine-id" } = {}): Promise<Machine> {
  const name = (await text("scutil", ["--get", "ComputerName"]).then((out) => out.trim(), () => "")) || hostname();
  if (override) return { id: override, name, idFrom: "config" };
  return { name, ...((await hardwareId(platform, machineIdPath)) ?? { id: `hostname:${hostname()}`, idFrom: "hostname" }) };
}

let machine: Promise<Machine> | undefined;
export const thisMachine = () => (machine ??= identify(loadConfig().factory.machineId));

/** macOS keeps "free" low on purpose, so memory in use excludes the pages the kernel can hand back at once. */
export function parseVmStat(output: string, totalBytes: number) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  if (!(pageSize > 0)) throw new Error("vm_stat has no page size");
  const pages = (name: string) => {
    const value = /^Pages (\w+):\s+(\d+)\.$/gm;
    for (const match of output.matchAll(value)) if (match[1] === name) return Number(match[2]);
    throw new Error(`vm_stat has no "Pages ${name}" line`);
  };
  const reclaimable = pages("free") + pages("inactive") + pages("speculative") + pages("purgeable");
  const usedBytes = totalBytes - reclaimable * pageSize;
  if (usedBytes < 0) throw new Error("vm_stat reports more reclaimable memory than the machine has");
  return { usedBytes, totalBytes };
}

/** Linux counts the cache it can hand back in MemAvailable, so memory in use is the rest. */
export function parseMeminfo(output: string) {
  const bytes = (name: string) => {
    const kb = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(output)?.[1];
    if (kb === undefined) throw new Error(`/proc/meminfo has no ${name} line`);
    return Number(kb) * 1024;
  };
  const totalBytes = bytes("MemTotal");
  return { usedBytes: totalBytes - bytes("MemAvailable"), totalBytes };
}

export function parseDf(output: string) {
  const [header, row] = output.trim().split("\n");
  if (!header?.startsWith("Filesystem") || !header.includes("1024-blocks") || !row) throw new Error("df output has no 1024-blocks table");
  const columns = row.trim().split(/\s+/);
  const totalKb = Number(columns[1]);
  const freeKb = Number(columns[3]);
  if (!Number.isFinite(totalKb) || !Number.isFinite(freeKb) || totalKb <= 0) throw new Error("df row has no block counts");
  return { freeBytes: freeKb * 1024, totalBytes: totalKb * 1024 };
}

/** The created_at of every migration applied to the database, from the table drizzle-kit migrate keeps. */
export async function appliedMigrations() {
  const { rows } = await db.execute<{ created_at: string }>(sql`select created_at from drizzle.__drizzle_migrations`);
  return rows.map((row) => Number(row.created_at));
}

/** Reads this checkout's commit and newest migration once, at startup: the process runs the code it loaded, whatever is pulled later. */
export async function runnerVersion(log: Log, dir = RUNNER_DIR) {
  const [commit, journal] = await Promise.all([
    text("git", ["rev-parse", "HEAD"], dir).then((out) => out.trim(), () => UNKNOWN),
    readFile(join(dir, "drizzle/meta/_journal.json"), "utf8"),
  ]);
  return versionGate({ commit, migration: newestMigration(JSON.parse(journal)), applied: appliedMigrations, log });
}

export type HeartbeatCollectors = {[K in keyof Heartbeat]: () => Promise<Heartbeat[K]> };
export type InventoryCollectors = { [K in keyof Inventory]-?: () => Promise<Inventory[K]> };

const settle = <T>(collect: () => Promise<T>) => collect().catch((): typeof UNKNOWN => UNKNOWN);

export function systemCollectors(
  capacity: () => Promise<Heartbeat["capacity"]>,
  version: () => Promise<Heartbeat["version"]>,
  tickSeconds: () => number,
): HeartbeatCollectors {
  const linux = process.platform === "linux";
  return {
    cpu: async () => ({ load1: loadavg()[0]!, cores: cpus().length }),
    memory: async () => (linux ? parseMeminfo(await readFile("/proc/meminfo", "utf8")) : parseVmStat(await text("vm_stat", []), totalmem())),
    // The volume that holds the worktrees: the data volume on macOS, the home directory's on Linux; -P keeps Linux's df to the POSIX table.
    disk: async () => parseDf(await text("df", linux ? ["-Pk", homedir()] : ["-k", "/System/Volumes/Data"])),
    capacity,
    version,
    planUsage: planUsageCollector(),
    tickSeconds: async () => tickSeconds(),
  };
}

export async function collectHeartbeat(collectors: HeartbeatCollectors): Promise<Heartbeat> {
  const [cpu, memory, disk, capacity, version, planUsage, tickSeconds] = await Promise.all([
    settle(collectors.cpu),
    settle(collectors.memory),
    settle(collectors.disk),
    settle(collectors.capacity),
    settle(collectors.version),
    settle(collectors.planUsage),
    settle(collectors.tickSeconds),
  ]);
  return { cpu, memory, disk, capacity, version, planUsage, tickSeconds };
}

export function parseOrigin(url: string) {
  return /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())?.slice(1).join("/");
}

export function inventoryCollectors(): InventoryCollectors {
  const { factory } = loadConfig();
  return {
    runnerSha: async () => (await text("git", ["rev-parse", "HEAD"], RUNNER_DIR)).trim(),
    t3: async () => readT3Runtime(),
    connect: connectStatus,
    projects: () => readProjects({ statePath: factory.t3StatePath, repos: factory.repos }),
    repos: async () =>
      Promise.all(
        factory.repos.map(async (path) => ({
          path,
          origin: await text("git", ["-C", path, "remote", "get-url", "origin"]).then((url) => parseOrigin(url) ?? UNKNOWN, () => UNKNOWN),
        })),
      ),
    harnesses: async () => readHarnesses(),
    sandbox: async () => {
      const imageBuild = baseImageBuild();
      return { ...sandboxReadiness(factory.sandbox), ...(imageBuild && { imageBuild }) };
    },
    push: async () => ({ publicKey: vapidFromEnv(process.env)?.publicKey ?? null }),
  };
}

export async function collectInventory(collectors: InventoryCollectors): Promise<Inventory> {
  const [runnerSha, t3, connect, projects, repos, harnesses, sandbox, push] = await Promise.all([
    settle(collectors.runnerSha),
    settle(collectors.t3),
    settle(collectors.connect),
    collectors.projects().catch((): Inventory["projects"] => ({ source: UNKNOWN })),
    collectors.repos().catch((): Inventory["repos"] => []),
    settle(collectors.harnesses),
    settle(collectors.sandbox),
    settle(collectors.push),
  ]);
  return { runnerSha, t3, connect, projects, repos, harnesses, sandbox, push };
}

/** Sets only `activity`, as writeHeartbeat sets only its own columns, so neither overwrites the other. */
export async function writeActivity(machineId: string, activity: Activity) {
  await db.update(machines).set({ activity }).where(eq(machines.id, machineId));
}

export async function writeHeartbeat(machine: Machine, heartbeat: Heartbeat, now: Date) {
  await db
    .insert(machines)
    .values({ id: machine.id, name: machine.name, last_seen_at: now, heartbeat })
    .onConflictDoUpdate({ target: machines.id, set: { name: machine.name, last_seen_at: now, heartbeat } });
}

export async function writeInventory(machineId: string, inventory: Inventory, now: Date) {
  const updated = await db
    .update(machines)
    .set({ inventory, inventory_at: now })
    .where(eq(machines.id, machineId))
    .returning({ id: machines.id });
  return updated.length > 0;
}

const hashOf = (inventory: Inventory) => createHash("sha256").update(JSON.stringify(inventory)).digest("hex");

export function inventoryReporter(write: (inventory: Inventory) => Promise<boolean>) {
  let written: string | undefined;
  return async (inventory: Inventory): Promise<"written" | "unchanged" | "missing"> => {
    const hash = hashOf(inventory);
    if (hash === written) return "unchanged";
    if (!(await write(inventory))) return "missing";
    written = hash;
    return "written";
  };
}

type Log = (event: string, detail?: Record<string, unknown>) => void;

export function createBeat({
  machine,
  heartbeatCollectors,
  inventoryCollectors: inventory,
  inventoryMs,
  timeoutMs = 60_000,
  log,
  now = Date.now,
}: {
  machine: Machine;
  heartbeatCollectors: HeartbeatCollectors;
  inventoryCollectors: InventoryCollectors;
  inventoryMs: number;
  /** A stalled collector or pool must not hold `running` forever and skip every later beat. */
  timeoutMs?: number;
  log: Log;
  now?: () => number;
}) {
  const report = inventoryReporter((value) => writeInventory(machine.id, value, new Date(now())));
  let running = false;
  let inventoryAt: number | undefined;
  /** Bumped by each fresh request, so an inventory collected before it does not count as fresh. */
  let freshAsked = 0;
  async function beatOnce(withInventory: boolean) {
    const started = now();
    const heartbeat = await collectHeartbeat(heartbeatCollectors);
    await writeHeartbeat(machine, heartbeat, new Date(now()));
    log("heartbeat", { ms: now() - started, unknown: Object.entries(heartbeat).filter(([, v]) => v === UNKNOWN).map(([k]) => k) });
    if (!withInventory || (inventoryAt !== undefined && now() - inventoryAt < inventoryMs)) return;
    const collectedAt = now();
    const asked = freshAsked;
    const result = await report(await collectInventory(inventory));
    if (result !== "missing" && asked === freshAsked) inventoryAt = collectedAt;
    log("inventory", { ms: now() - collectedAt, result });
  }

  /**
   * `inventory: false` writes only the heartbeat, for the startup beat that runs before the reconcile;
   * `fresh` collects the inventory now, for a change the panel should not wait inventoryMinutes for.
   */
  return async function beat({ inventory: withInventory = true, fresh = false } = {}) {
    if (fresh) {
      freshAsked++;
      inventoryAt = undefined;
    }
    if (running) {
      log("heartbeat:skipped", { reason: "the previous beat is still running" });
      return;
    }
    running = true;
    try {
      await withTimeout(() => beatOnce(withInventory), timeoutMs, (error) => log("heartbeat:late-error", errorDetail(error)));
    } catch (error) {
      log("heartbeat:error", errorDetail(error));
    } finally {
      running = false;
    }
  };
}
