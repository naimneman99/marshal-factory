import { hosts } from "../../lib/host";
import { modalHost } from "../../lib/modal-host";

/**
 * Registers the Modal sandbox host, so a job with a sandbox_id runs there (lib/host.ts). runner/ops.ts
 * calls it when it loads, as the module-level assignment it replaces did; once runner/index.ts calls it
 * itself, that call can go. runner/lifecycle.ts registers `hosts.wake` the same way.
 */
export function wireHosts() {
  hosts.sandbox = modalHost;
}
