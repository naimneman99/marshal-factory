import "./test-guard";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { journalArgs, LAUNCHD_LOG, launchdPlist, lingerOn, servicePath, SYSTEMD_UNIT, systemdUnit } from "../lib/runner-service";

const spec = {
  bun: "/home/ada/.bun/bin/bun",
  root: "/home/ada/marshal-factory",
  path: servicePath(["/home/ada/.bun/bin", "/usr/bin"]),
  home: "/home/ada",
  t3: "/home/ada/.t3/bin/t3",
};

assert.equal(spec.path, "/home/ada/.bun/bin:/usr/bin:/bin:/usr/sbin:/sbin", "the tools' directories first, each once, then the system ones");

assert.equal(
  systemdUnit(spec),
  `[Unit]
Description=marshal-factory runner

[Service]
WorkingDirectory=/home/ada/marshal-factory
ExecStart="/home/ada/.bun/bin/bun" "/home/ada/marshal-factory/runner/index.ts"
Environment="PATH=/home/ada/.bun/bin:/usr/bin:/bin:/usr/sbin:/sbin"
Environment="HOME=/home/ada"
Environment="T3CODE_CLI_PATH=/home/ada/.t3/bin/t3"
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`,
  "a user unit that starts bun on the runner in the checkout and restarts it",
);

const odd = systemdUnit({ ...spec, root: '/home/ada/my "100%" $factory', t3: "C:\\t3" });
assert.match(odd, /^WorkingDirectory=\/home\/ada\/my "100%%" \$factory$/m, "WorkingDirectory takes the rest of the line, with % escaped");
assert.match(odd, /^ExecStart="\/home\/ada\/.bun\/bin\/bun" "\/home\/ada\/my \\"100%%\\" \$\$factory\/runner\/index.ts"$/m, "ExecStart quotes, escapes % and $");
assert.match(odd, /^Environment="T3CODE_CLI_PATH=C:\\\\t3"$/m, "a backslash is escaped");

const plist = launchdPlist({ ...spec, root: "/Users/ada/a&b" });
assert.match(plist, /<key>Label<\/key><string>com\.marshal-factory\.runner<\/string>/);
assert.match(plist, /<string>\/Users\/ada\/a&amp;b\/runner\/index\.ts<\/string>/, "the plist escapes XML");
assert.match(plist, new RegExp(`<key>StandardOutPath</key><string>${LAUNCHD_LOG}</string>`), "launchd logs to the file");
assert.ok(LAUNCHD_LOG.startsWith(homedir()));

assert.equal(lingerOn("Linger=yes\n"), true);
assert.equal(lingerOn("Linger=no\n"), false);
assert.equal(lingerOn(""), false, "no answer from loginctl counts as off, so the hint shows");

assert.deepEqual(
  journalArgs(new Date("2026-11-30T12:00:00.900Z")),
  ["--user", "-u", SYSTEMD_UNIT, "-o", "cat", "--no-pager", "--since", "@1796040000"],
  "the journal from the restart's second on, bare messages only",
);

console.log("runner service regressions passed");
