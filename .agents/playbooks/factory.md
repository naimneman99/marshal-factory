# Factory run: notes for marshal-factory

Notes about this repository only. The factory playbook named in the launch message is authoritative; where these notes differ from it, it wins.

## The preview panel for UI work

A change that shows on a panel page is checked on the real board, not on a temporary page. The implementer:

1. Starts the panel in the background: `bun scripts/preview-panel.ts`. It needs the `neon` CLI signed in, `.neon` or `NEON_PROJECT_ID`, and the live checkout's `.env.local` (`~/.local/share/marshal-factory/.env.local`); the worktree needs no `.env.local` of its own. It creates a Neon branch of production, migrates it to this worktree's schema, creates a test owner there and starts `next dev` on a free port. When it is ready it prints the URL, the test owner's email and password, the branch id, its `DATABASE_URL` and its own `pid`.
2. Signs in at that URL in the `playwright` browser with the printed credentials. Clear the browser's cookies first when an earlier preview ran in the same session: its session cookie is for `localhost` on any port and keeps the sign-in page from loading.
3. Runs the pack's manual check there and takes its screenshots there with `browser_take_screenshot`. The board holds production's jobs as of the branch's creation. To change data for a check, write to the printed `DATABASE_URL` with `psql`; never to the `.env.local` database.
4. Stops it with `kill -INT <printed pid>` before the turn ends. That stops the server and deletes the branch; a branch a SIGKILL leaves behind expires within 2 hours.

Never start a runner against a preview branch. The panel runs in test mode (`FACTORY_TEST_BRANCH_ID`), so an action that would reach Linear, GitHub, T3 or the deployed ingest throws instead.
