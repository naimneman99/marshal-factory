# Instelit

Instelit turns Linear issues into pull requests while you watch.

You label an issue in Linear, or file one from the panel. A runner on your Mac picks it up within seconds and starts a [T3 Code](https://github.com/pingdotgg/t3code) thread for it on its own branch, `factory/<issue>`, either on the Mac itself or in its own [Modal](https://modal.com) sandbox in the cloud. The thread runs a harness (Claude Code, Codex, or another agent T3 offers, such as Cursor) with PStack, and works the issue on its own: triage, investigation, implementation, verification, and a pull request. Every stage, subagent, model and dollar spent streams live to a web panel, which notifies your phone and desktop when something needs you. When the agent needs a decision, it asks on the Linear issue and continues once you reply.

When the PR is ready, the agent reports whether it is confident it built what the issue asked for. In repos you switch to **Merge when confident**, the factory merges every PR the agent is confident about and that clears the hard limits (green checks, no conflicts, no open Bugbot findings, checks verified at the PR head), and reverts a merge that turns main red. Everything else is handed to you to review and merge from the panel or GitHub ([Merge decisions](docs/operations.md#merge-decisions)).

![The whole factory: sources, Neon, your Mac, Modal, Vercel and GitHub, with the numbered path one ticket takes](docs/images/factory-diagram.jpg)

The pieces:

- **Core** ([docs/core.md](docs/core.md)): the five contracts the rest serves (job state machine, stage protocol, evidence at head, merge decision, context pack) and the agent interface, each anchored to the line that defines it. Read it first.
- **Panel** (`app/`, `components/`): a Next.js app on Vercel. Its **Jobs** page shows every job as a board or a list (the header's Board/List switch; the panel remembers your pick), with each run's timeline and cost in a side panel you can expand to full view. **Inbox** lists what needs you: questions, PRs to review, failures. The panel files jobs and approves merges, and installs as an app that receives the factory's notifications. Only the owners can sign in.
- **Ingest Function** (`functions/ingest/`): a Neon Function that receives the Linear and GitHub webhooks and the reporter's events, and writes them to Postgres.
- **Runner** (`runner/`): a Bun daemon on your Mac, run by launchd (or on Linux, by systemd). It is the only part that touches T3, git and the GitHub API, starts and hibernates the Modal sandboxes, makes every merge, and sends the Web Push notifications.
- **Reporter** (`hooks/`, `mcp/`): Claude Code hooks and a small MCP server, installed into each target repo. They send the run's progress to the ingest Function.
- **Playbook** (`playbooks/factory.md`): the instructions every factory thread follows. It extends PStack's bug-fix and feature playbooks.

## What you need

Accounts:

- **Linear**, with a team for factory work and a personal API key.
- **GitHub**, for the target repo and a GitHub App the setup creates for you.
- **Neon**, for Postgres, Auth, Realtime and the ingest Function.
- **Vercel**, for the panel.
- Optional: **Modal**, to run jobs in cloud sandboxes ([Running jobs in Modal sandboxes](#running-jobs-in-modal-sandboxes)).

Notifications need nothing more than the panel on HTTPS ([Notifications](#notifications)).

On the machine that runs the factory:

- macOS or Linux. On macOS the runner installs as a launchd agent and identifies the Mac by its hardware UUID. On Linux it installs as a systemd user unit, logs to the journal, and identifies the machine by `/etc/machine-id`.
- [Bun](https://bun.sh), git, and the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`). Threads push branches and open PRs with your own git and `gh` credentials.
- Claude Code with the PStack plugin installed.
- T3 Code, running, with its `t3` command line tool. The installer looks for it at `~/.t3/bin/t3`, then on your `PATH`; `--t3 <path>` names another. It ignores `T3CODE_CLI_PATH`, which a shell inside the T3 desktop app sets to the desktop's own instance.
- The `neon` CLI, signed in, and the `vercel` CLI.
- `jq` and `openssl`, used by a few commands below.

## Install

These steps set up one factory: one Neon project, one panel, and one Mac running the runner. Do them in order. Several steps depend on values an earlier step creates.

### 1. Clone the factory

```sh
git clone https://github.com/<you>/marshal-factory.git ~/code/marshal-factory
cd ~/code/marshal-factory
bun install
```

Fork the repo first if you want Vercel to deploy your copy. Nothing runs from this checkout: the installers below clone it to the **live checkout** `~/.local/share/marshal-factory`, which the runner, the panel and your target repos' hooks run from, and `bun scripts/rollout.ts` moves from one release to the next. Edit this checkout freely.

### 2. Change the two values tied to the original setup

- `scripts/setup-github-app.ts`: the manifest uses this fork's name (`Instelit Factory (naimneman99)`) and URL. GitHub App names are unique across GitHub, so change the name if GitHub reports it is taken.
- `lib/migrate-guard.ts`: `PRODUCTION_ENDPOINTS` names the production database endpoint, so a preview build can never migrate production. You fill it in at step 4.

### 3. Prepare Linear

In the Linear team you want the factory to work in:

- Note the team key, the prefix of its issue ids. The defaults assume `FAC`.
- Make sure the team has the workflow states **Todo**, **In Progress**, **In Review** and **Done**. The factory moves issues between them by name.
- Create a label named `factory`. Only issues with this label in an unstarted state (such as Todo) are picked up.
- Create a personal API key under Settings → Security & access.

If your team key or label differs, set them in every place listed under [Settings](#settings).

### 4. Create the Neon backend

Create a project, link this checkout to it, and turn on Realtime for `main`:

```sh
neon projects create --name marshal-factory
neon init --no-agent-setup      # links this directory to the project; writes .neon
neon realtime enable --branch main --allowed-origin '*'
```

Create `.env.local` with the secrets you choose yourself:

```sh
cat > .env.local <<EOF
FACTORY_INGEST_SECRET=$(openssl rand -hex 32)
LINEAR_WEBHOOK_SECRET=$(openssl rand -hex 32)
NEON_AUTH_COOKIE_SECRET=$(openssl rand -base64 32)
FACTORY_OWNER_EMAILS=you@example.com
LINEAR_API_KEY=<your Linear API key>
FACTORY_TEAM_KEY=FAC
FACTORY_LABEL=factory
EOF
bun scripts/vapid-keys.ts mailto:you@example.com >> .env.local
chmod 600 .env.local
```

The last line adds the key pair for [notifications](#notifications): `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` for the runner, and `NEXT_PUBLIC_VAPID_PUBLIC_KEY` for the panel.

Deploy `neon.ts` to `main`, which turns on Neon Auth and deploys the ingest Function. The GitHub App doesn't exist yet, so pass a placeholder for its webhook secret. Step 6 replaces it.

```sh
GITHUB_APP_WEBHOOK_SECRET=pending neon deploy --branch main --env .env.local --no-env-pull
```

Pull the values Neon generated (connection strings, Auth, Realtime, and the Function's URL), then create the tables:

```sh
neon env pull --branch main
echo "NEXT_PUBLIC_NEON_REALTIME_URL=$(grep '^NEON_REALTIME_URL=' .env.local | cut -d= -f2-)" >> .env.local
bun run db:migrate
```

`.env.local` now also holds `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `NEON_AUTH_BASE_URL`, `NEON_REALTIME_URL`, `NEON_REALTIME_SECRET` and `NEON_FUNCTION_INGEST_BASE_URL`.

Finally, put the production endpoint id into `PRODUCTION_ENDPOINTS` in `lib/migrate-guard.ts`. It is the `ep-…` part of the host in `DATABASE_URL`, without `-pooler`.

### 5. Write the runner's config

The runner and the reporter read `~/.config/marshal-factory/config.json`:

```sh
mkdir -p ~/.config/marshal-factory
set -a; source .env.local; set +a
jq -n --arg key "$LINEAR_API_KEY" --arg url "$NEON_FUNCTION_INGEST_BASE_URL/ingest" --arg secret "$FACTORY_INGEST_SECRET" \
  '{linearApiKey: $key, ingestUrl: $url, secret: $secret, factory: {teamKey: "FAC", label: "factory"}}' \
  > ~/.config/marshal-factory/config.json
chmod 600 ~/.config/marshal-factory/config.json
```

`secret` must equal `FACTORY_INGEST_SECRET`, or ingest rejects the reporter's events. [Settings](#settings) lists the optional limits you can add under `factory`.

### 6. Create the GitHub App

The runner reads and merges PRs as a GitHub App, not as your `gh` login:

```sh
bun scripts/setup-github-app.ts
```

A browser page opens and sends the app manifest to GitHub. Click **Create GitHub App**, pick the repos the factory may work in, and click **Install**. The script saves the app's id, private key and webhook secret to `~/.config/marshal-factory/github-app.json` (mode 600). You can add repos to the installation later in GitHub's app settings.

Now give the ingest Function the real webhook secret:

```sh
neon functions deploy ingest --branch main --src functions/ingest/index.ts \
  --env GITHUB_APP_WEBHOOK_SECRET="$(jq -r .webhook_secret ~/.config/marshal-factory/github-app.json)"
```

### 7. Create the Linear webhook

```sh
bun scripts/install-webhooks.ts
```

This registers a webhook on your team (Issue and Comment events) that points at the ingest Function, and records its id in the config. Running it again reuses the existing webhook.

### 8. Deploy the panel

Import the repo into Vercel as a Next.js project. `vercel.json` already sets the build command (migration guard, then migrations, then build) and the region. Then:

- Add these environment variables for Production. Mark the secrets as Sensitive.
  - `DATABASE_URL`, `DATABASE_URL_UNPOOLED`
  - `NEON_AUTH_BASE_URL`, `NEON_AUTH_COOKIE_SECRET`
  - `NEON_REALTIME_URL`, `NEXT_PUBLIC_NEON_REALTIME_URL`, `NEON_REALTIME_SECRET`
  - `FACTORY_OWNER_EMAILS`
  - `LINEAR_API_KEY`, used by the New job form
  - `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`, from `~/.config/marshal-factory/github-app.json`, so **Add repository** can list the repos the App reaches
  - `FACTORY_TEAM_KEY` and `FACTORY_LABEL`, if they differ from `FAC` and `factory`
  - Optional: `FACTORY_PANEL_SOURCE=github`, so **New job** files GitHub issues through the App instead of Linear issues
  - Optional: `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`, so you can paste a repo's secrets in the panel instead of running a command on the Mac
  - `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, from `.env.local`, so browsers can subscribe to [notifications](#notifications)
- Set the Ignored Build Step to `[ -z "$DATABASE_URL" ]`, so previews without a database are skipped. To get previews with their own Neon branch, connect Neon's Vercel integration. Each preview then migrates its own branch, and the migration guard stops any preview that points at production.

Deploy, then add the panel's production URL to Neon Auth's trusted domains; the example uses `https://marshal-factory.vercel.app`, so put your own domain in its place. A new branch has none, and without this sign-up fails with "Create account failed: Invalid origin.":

```sh
neon neon-auth domain add https://marshal-factory.vercel.app --branch main
```

Then create your owner account. Sign-up is off by default. The [owner account steps](docs/operations.md#panel-access-and-deploys) turn it on briefly, so you can register with an address from `FACTORY_OWNER_EMAILS` and confirm it with the emailed code.

### 9. Start the runner

```sh
bun scripts/install-runner.ts
tail -f ~/Library/Logs/marshal-factory/runner.log
```

This installs the LaunchAgent `com.marshal-factory.runner`, running from the live checkout `~/.local/share/marshal-factory`: on the first install a clone of this checkout at its commit, with a copy of its `.env.local`, so later edits here change nothing that runs. It starts at login and restarts if it exits. Within a minute the log shows `realtime` `live` and a `heartbeat`, and your Mac appears under **Machines** in the panel. The runner still needs a repo to work in, which the next section adds.

On Linux the same command installs the systemd user unit `marshal-factory-runner.service`, and the log is the journal:

```sh
bun scripts/install-runner.ts
journalctl --user -u marshal-factory-runner -f -o cat
loginctl enable-linger $USER
```

Without linger, the runner stops when you log out and waits for a login after a reboot; the installer reminds you while it is off.

## Add your repo

A target repo is any git repo whose `origin` is on GitHub and whose default branch is `main`. The GitHub App must be installed on it.

```sh
bun scripts/install-target.ts ~/code/my-app
```

This writes two things into the repo:

- `.claude/settings.json`: the reporter hooks.
- `.mcp.json`: the `factory-report` MCP server.
- Not `.agents/playbooks/factory.md`. Threads follow the factory's own `playbooks/factory.md`, which every launch message names. A repo may keep that file for notes about itself, and the installer never touches it.

The hooks and the server name `${HOME}/.local/share/marshal-factory`, not your checkout's path, so the same committed files work on every machine. That path is the live checkout, a clone nobody edits: the installer clones this checkout there when it is missing or still a link (`cloned`, `replaced` or `unchanged` in its output). Every machine that runs jobs needs it, so run the installer once there too. It refuses to replace a directory there that is not a git checkout.

It merges with any settings the repo already has, adds `.claude/**` to the ESLint ignores when it can, and adds the repo to `factory.repos` in your config. A repo wired before the stable path names one machine's checkout; running the installer again moves it over and keeps the repo's own hooks and servers. Running it again after that changes nothing.

Commit those files and push them to `main`. Every thread starts from a fresh worktree of `origin/main`, so a thread can only see the hooks once they're on `main`.

Then restart the runner so it loads the new repo: `bun scripts/install-runner.ts --uninstall && bun scripts/install-runner.ts`. At startup the runner adds each checkout in `factory.repos` to the panel's **Repositories** page, and the first one becomes the default repo when there is none yet.

## Repositories

The factory can work in several repos. **Repositories** in the panel lists each one with its open jobs, its last job, where its jobs can run (Modal, a runner's local checkout, or neither yet) and how far the factory may merge there. Open a repo to change its display name, make it the default, disable it, give it a default harness and place, or set merging and **Require Bugbot review**.

An issue picks its repo with a child of the **Repository** label group in Linear, named by the repo's display name (`factory-demo` for `ski043/factory-demo` unless you rename it). An issue without one goes to the default repo. A label that names an unknown or disabled repo also goes to the default, and the issue gets one comment saying so. **New job** has a Repository select and always files the issue with its Repository label.

Per repo, a default harness and place apply when the ticket has no Harness or Runs on label: the ticket's label beats the repo default, which beats Settings. A local run needs the runner's checkout of the repo; without one the job runs in a Modal sandbox when Modal is ready, and otherwise stays queued.

To add a repo, click **Add repository** on the Repositories page and pick one of the repos the GitHub App can reach. **Grant access to more repositories** opens the App's installation settings when the one you want is missing. The factory then onboards it without you:

1. If the repo's `main` has a `.factory/setup.json`, the factory uses it. Otherwise an agent reads the repo in a Modal sandbox, writes that setup recipe, runs the setup and every check until they pass, and opens a pull request titled **Add the factory setup recipe**. Merge it when it looks right.
2. If the recipe names secrets the checks need, the repo shows **Needs input** with each name and what it is for. Paste the values in the repo's detail pane, or, when the panel has no Modal token, run the command it shows on the runner Mac (`bun scripts/repo-secret.ts owner/name NAME`), which asks for the value without echoing it. Values go straight to a Modal secret for that repo and are never stored by the factory.
3. The factory builds a warm sandbox image with the repo cloned and set up, and the repo turns **Ready**. Its Modal jobs start from that image, and a push to `main` that changes the recipe or a lockfile rebuilds it in the background.

The new repo also gets its child in the **Repository** label group. A repo you also want to run locally still needs `bun scripts/install-target.ts` on the runner Mac ([Add your repo](#add-your-repo)). [docs/operations.md](docs/operations.md#onboarding-a-repository) has the details.

The Jobs page and the Inbox have a repository filter in the header. It is kept in `?repo=owner/name` and remembered for the next visit. Cards and rows show their repo once more than one repo has jobs.

## Use it

**Start a job.** Either:

- In Linear, add the `factory` label to an issue in Todo.
- In the panel, click **New job**, then write a title, a description, and optionally paste or drop images. The panel files the issue in Linear for you.

To run one issue on another harness or place than Settings, add a child of the **Harness** or **Runs on** label group, and to send it to another repo than the default, a child of **Repository**; `bun scripts/sync-linear-labels.ts` creates the groups ([Per-ticket overrides](docs/operations.md#per-ticket-overrides), [Repositories](#repositories)).

Within seconds the issue moves to In Progress, a comment says the factory took it, and a card appears on the board. Write the issue the way you would for a colleague who can't ask questions: what's wrong or what you want, and how you'll know it's done. Images on the issue are downloaded and given to the thread.

**Watch it.** Cards move through Queued, Triage, Investigating, Implementing, Verifying and PR. Open a card to see the stage history, the agents and subagents, the models, and the spend; the expand button next to its close button (or `?full=1` in the link) opens it in full view, and Esc goes back. **Other activity** lists Claude Code sessions that report no factory stage, such as work you start by hand in a target repo. **Machines** shows each runner's Mac, its load, and its T3 projects.

![The panel's board: runs grouped by stage, each card showing its ticket, model, spend, and machine](docs/images/panel-board.png)

**What needs you.** The panel's **Inbox** collects everything waiting on you: questions, PRs handed over for review, failures, failed reverts and stops that couldn't be confirmed, each with its actions. With [notifications](#notifications) on, each one also notifies your devices, and the notification opens the item in the panel.

**Answer questions.** When the issue is ambiguous or something blocks the run, the card moves to Waiting, and the question is posted as a comment on the Linear issue, usually with options to pick from. Reply on the issue or in the Inbox. The thread continues with your answer.

**Review and merge.** At the PR stage, the issue moves to In Review with a link to the pull request, and the agent reports whether it is confident in what it built. In a repo set to **Merge when confident**, a confident PR that clears the hard limits is merged by the factory. Otherwise it lands in the Inbox: review it as you would any PR, then merge from the panel (**Merge**, or **Approve and merge** in the Inbox) or on GitHub, or send it back with **Request changes**. Every merge the factory makes, including your approvals, is done by the runner. Either way, the issue moves to Done and the worktree or sandbox is cleaned up. If main moves on and the PR conflicts, the factory tells the thread to merge main and fix it.

**Try it, before and after the merge.** Once a job has opened a PR, **Try demo** sits next to **Pull request** on its detail and on its Inbox item (before that it shows disabled). The job's runner checks out the job's version in a throwaway worktree on its own machine: the PR's current head while it is in review, the factory's merge commit once it merged (the PR head when the merge happened on GitHub). It runs the `demo` command from that commit's `.factory/setup.json`, after its `setup` commands; a commit without a recipe uses the one on the default branch, or else the one onboarding wrote while its recipe PR is still open, so a newly onboarded repo has its demo from the first increment. A desktop app opens its window on that machine. A web app gets a free port in `PORT`, and the panel links to the recipe's `url` with that port. **Restart at the latest push** picks up new commits, and **Stop demo** ends it. A merge or close leaves a running demo alone; a runner restart ends it. A repo without a `demo` command shows what to add:

```json
"demo": { "command": "bun dev --port $PORT", "url": "http://localhost:$PORT" }
```

For a desktop app, leave out `url`, as in `{ "command": "flutter build linux && build/linux/x64/release/bundle/app" }`.

**Stop a job.** Remove the `factory` label, or cancel the issue. The runner stops the thread.

**When it fails.** A job fails when the agent gives up, or when it stays stuck after one nudge. The reason is posted on the issue, the issue goes back to Todo, and the label changes to `factory-failed`. To retry, press **Retry** on the job's item in the panel's Needs you inbox, with an optional note for the next attempt, or add `factory` to the issue again. The retry runs on a new branch (`factory/FAC-7-a2`). A failed job's worktree is kept for three days, so you can look at what it did. Spend is measured per attempt and shown on the card; no amount stops a run.

## Settings

The panel's **Settings** page holds what you change day to day: the default harness and model for new jobs, where jobs run (**Run jobs on**: this Mac or Modal, with what's still missing for Modal), and your notifications. Per repo, **Repositories** sets merging (**Off**, **Trial** or **Merge when confident**) and **Require Bugbot review**. A ticket's **Harness**, **Runs on** and **Repository** labels beat the repo's defaults, which beat Settings.

The optional `factory` object in `~/.config/marshal-factory/config.json` overrides these defaults (from `lib/config.ts`):

- `teamKey` (`FAC`) and `label` (`factory`): the Linear team and label to work on.
- `maxInFlight` (4): how many jobs this Mac runs at once.
- `person` (unset): the email of the person this runner works for, when several people share the factory. It runs their tickets (by Linear assignee) and unassigned ones, and leaves a ticket assigned to another person with a runner for that runner; unset, it runs only tickets that are no one's. A ticket assigned to someone who never ran a runner counts as no one's, so a single-person factory needs no `person`. See [People and responsibility](docs/operations.md#people-and-responsibility).
- `provider` (`claudeAgent`) and `model` (`claude-opus-5-5`): what new threads run on when Settings holds no choice.
- `harness` (none): `{ "provider": ..., "model": ... }` pins this machine's harness over Settings, for a machine whose subscriptions allow only some. A repo default and a ticket's **Harness** label still beat it.
- `stuckAfterMinutes` (30) and `failAfterNudgeMinutes` (30): when a quiet job gets nudged, and when it fails after the nudge.
- `cleanupGraceDays` (3): how long a failed job's worktree is kept.

[docs/operations.md](docs/operations.md) lists the rest.

If you change the team key or label, also change them in the ingest Function (`FACTORY_TEAM_KEY` and `FACTORY_LABEL`, with the `neon functions deploy` command from step 6) and in Vercel. Then rerun `bun scripts/install-webhooks.ts` for a new team.

## Running jobs in Modal sandboxes

Instead of this Mac's T3, the runner can start each job in its own Modal sandbox, so jobs don't share a machine and more of them run at once. On the runner Mac:

```sh
uv tool install modal && modal token new
bun scripts/sandbox-image.ts
mkdir -p ~/.codex-factory-1 && CODEX_HOME=~/.codex-factory-1 codex login --device-auth
```

For Claude Code jobs, run `claude setup-token`, add the token as `CLAUDE_CODE_OAUTH_TOKEN=...` to `.env.local` in the live checkout and restart the runner. Without it, those jobs run on Codex. A Claude Code job needs no Codex login, so with the token any number of them run side by side, up to `factory.sandbox.maxParallel` (4) and `factory.maxInFlight` (4). Each Codex job holds one Codex login while its sandbox runs: each extra login (`~/.codex-factory-2` and so on) lets one more Codex sandbox run; list them in `factory.sandbox.codexSlots`.

Then set **Run jobs on** to Modal in the panel's Settings, which shows anything still missing. A job waiting for review or an answer hibernates to a snapshot after five minutes and wakes when it is needed, so it does not pay for a running sandbox while it waits. Claude Code and Codex jobs show stages and cost; other harnesses show neither. The runner rebuilds the image itself when a pin or a playbook changes; rebuild it by hand (`bun scripts/sandbox-image.ts`) when you change the hooks or the MCP server. [docs/operations.md](docs/operations.md#running-jobs-in-modal-sandboxes) has the details, including opening a sandboxed job in T3.

## Notifications

The panel notifies your phone and desktop when a job needs you, and when the factory merges or reverts on its own. It uses Web Push: you install the panel as an app on each device, and a runner sends the notifications. A notification only tells you; tapping it opens the job's item in the panel, where you act.

1. **Keys.** Step 4 put a VAPID key pair in `.env.local` (`bun scripts/vapid-keys.ts mailto:you@example.com` prints a new one). Every runner's `.env.local` needs the same `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`, so copy them to your partner's checkout, and the panel needs the public key as `NEXT_PUBLIC_VAPID_PUBLIC_KEY`. Restart each runner after adding them. Any runner with the keys sends, and two runners never send the same notification twice.
2. **HTTPS.** Browsers only subscribe on a secure origin. Vercel's URL is one; to serve the panel from your own Linux machine instead, run `bun scripts/install-panel.ts`, which builds the panel in the live checkout `~/.local/share/marshal-factory` and installs the systemd user unit `marshal-factory-panel.service` serving it on `127.0.0.1:3000`, and put `tailscale serve --bg 3000` in front, which serves it at `https://<machine>.<tailnet>.ts.net` to your tailnet. Add that origin to Neon Auth's trusted domains as in step 8.
3. **Install.** On each device, open the panel and install it: on an iPhone or iPad, **Share** → **Add to Home Screen**, then open it from the Home Screen (iOS delivers web notifications only to Home Screen apps); on Android, **Install app** in Chrome's menu; on a desktop, the install button in Chrome's or Edge's address bar, or **File** → **Add to Dock** in Safari. Desktop browsers also notify without installing.
4. **Enable.** In **Settings** → **Notifications**, turn on **This device** and allow notifications. Choose what it hears about: **My jobs and unassigned ones**, or **All jobs**, to back up your partner. Pick your events and optional quiet hours, **Save**, then **Send test**.

A job goes to the devices of its responsible person (its Linear assignee, see [People and responsibility](docs/operations.md#people-and-responsibility)), to everyone's devices while it has none, and to every device set to **All jobs**. The events and quiet hours are each person's own. [docs/operations.md](docs/operations.md#notifications) has the details.

## Updating

The runner runs from the live checkout at `~/.local/share/marshal-factory`, a clone nobody edits. Move it to a release tag with:

```sh
bun scripts/rollout.ts --ref v0.2.0
```

Without `--ref` it follows `main`.

It refuses a commit whose `factory-checks` CI run did not pass (`--skip-checks` overrides that), waits for Vercel's production deploy (which runs the migrations), stops the runner, checks the live checkout out at the ref, migrates, redeploys the ingest Function and rebuilds the sandbox image when they changed, and starts the runner again. [docs/operations.md](docs/operations.md#rolling-out-a-merge) has the steps and the opt-in canary.

With runners on several machines, roll out on each. A runner whose database has a migration its checkout lacks claims and launches nothing new until it is rolled out; it still watches and stops the jobs it holds, logs `version:behind`, and **Machines** shows it in red.

## Troubleshooting

- **Start with the runner log**: `~/Library/Logs/marshal-factory/runner.log` on macOS, `journalctl --user -u marshal-factory-runner -o cat` on Linux. Each line is one JSON event. Errors name the step that failed.
- **An issue isn't picked up.** Check that it is in your team (`teamKey`), has the label, and is in an unstarted state such as Todo. Also check that **Repositories** lists at least one repo or `factory.repos` isn't empty, and that the Linear webhook exists under Linear → Settings → API. The runner also polls every 90 seconds, so a missed webhook only delays the job.
- **Machine shows offline.** The runner isn't sending heartbeats. Check `launchctl list | grep marshal-factory` (Linux: `systemctl --user status marshal-factory-runner`), then the log. Run `bun runner/index.ts --once` in the live checkout to do one pass by hand and see its output.
- **Sign-up fails with "Invalid origin."** Neon Auth only accepts sign-ups from its trusted domains, and the panel's domain isn't one of them. Run `neon neon-auth domain add https://<your panel domain> --branch main`, then sign up again. See [the owner account steps](docs/operations.md#panel-access-and-deploys).
- **The board has no live updates.** Check the three Realtime variables in Vercel. Previews never subscribe to live updates; only production does.
- **No notifications arrive.** **Settings** → **Notifications** says when no runner has the VAPID keys, when one sends with another key than the panel's, and when a device is paused after repeated failures. On an iPhone, the panel must be opened from the Home Screen. A runner logs each pass as its `notify` step, with any push service's refusal.
- **A run has no stages or costs.** The target repo's hooks aren't reaching ingest. Check that the files from `install-target` are on the repo's `main`, and that `secret` in your config equals `FACTORY_INGEST_SECRET` in the Function.
- **You moved the live checkout.** The LaunchAgent or systemd unit runs the live checkout at `~/.local/share/marshal-factory`; run `install-runner` again, which clones it there when it is missing or a link.
- **Repositories shows a repo as failed with "The image build was still running after 45 minutes, so the factory stopped it."** The runner never saw the warm-image build finish, for example because a rollout restarted it while the build ran. Until a new image lands, that repo's jobs run without a warm image (the runner logs `sandbox:warm-image-outdated`), so they clone and install from scratch. Press **Rebuild image** on the repo's Repositories entry; the image builds in a few minutes and the repo returns to Ready. See Freshness in [Onboarding a repository](docs/operations.md#onboarding-a-repository).

## Extending the factory

The runner's work comes from the plugins listed in `factory.plugins.ts`. To add your own, write one file and add one line to that list; nothing is loaded from disk.

- **A tick step**: `defineStep({ name, after: ["pullRequests"], every: 3_600_000, run: async (ctx) => ... })` from `runner/plugin.ts`, in a plugin's `steps`. `after` names the steps it must follow; without it, the step runs at the end of the tick. `every` is optional.
- **An intent kind**: add its route and attempts to `MOD_INTENT_KINDS` in `lib/intent-kinds.ts`, which the panel and the ingest Function read, then handle it with `defineIntent({ kind, detail: zodSchema, handle: async (intent, ctx) => ... })` from `runner/intents.ts`, in a plugin's `intents`. Write the intent with `knownIntentKind(kind)`.
- **A pass**: `{ name, on: ["tick"], run }` in a plugin's `passes`, for work that should run as its own queue step after each tick rather than inside it.

The runner refuses to start when a kind has no handler or two, or when a step names an unknown step or the steps form a cycle; `bun run test:regressions plugins` checks the same without starting it. [docs/operations.md](docs/operations.md#parts) has the details.

## Developing

Work in a separate clone or worktree, never in the live checkout. Run `bun dev` for the panel against a Neon branch of your own, not `main`.

`bun run test:regressions` runs every `scripts/*-regressions.ts` against a throwaway Neon branch made from production. It deletes the branch when the run ends. Pass a prefix to run a subset, for example `bun run test:regressions ingest`. During a test run, the real Linear client, the GitHub App and `t3` commands refuse to run, so a test can't touch real work.

## Further reading

- [docs/operations.md](docs/operations.md): how each part behaves, including the runner, write-back, retries, spend, cleanup, the watchdog, sign-in and deploys.
- [playbooks/factory.md](playbooks/factory.md): what each factory thread is told to do.
- [docs/research/](docs/research/): background reports from the initial investigation.
- [docs/archive/](docs/archive/): one record per released version, with its metrics and findings. [docs/plans/](docs/plans/): the plan for the next one; `bun scripts/milestone.ts "v0.2.0"` shows where it stands.
