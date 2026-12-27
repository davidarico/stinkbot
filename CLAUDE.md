# CLAUDE.md

Context for working in this repo that doesn't belong in the README.

## What this is

A Discord bot ("StinkBot") that runs Werewolf/mafia games, plus a Next.js frontend where moderators manage games and browse message archives. One person project (David). Production traffic is real Discord servers running live games - be careful with anything touching game state.

## Monorepo shape

- npm workspaces: `bot`, `frontend`, `database`. Run workspace scripts from the repo root (`npm run bot:dev`, `npm run db:migrate`, etc.).
- `e2e/` is **not** a workspace either: the local-DB + dev-server harness described under Bot.
- `engine-generator/` is **deprecated**. It was a standalone TypeScript night-action calculator, never wired into the bot or frontend, and is not a workspace. Neither app calculates night actions at all; mods resolve them by hand. Don't build on it or treat its `RULES.md`/`rules.json` as the current game rules.
- The frontend's old OpenAI night-action calculation is gone, but the `openai` dependency in `frontend/package.json` and the root `package.json` still lingers unused.

## Bot (`bot/`)

- Prefix commands only (`Wolf.command`), no slash commands. Prefix comes from `BOT_PREFIX` (default `Wolf.`); the per-server *game/channel* prefix (e.g. `g1-townsquare`) is separate and lives in `server_configs.game_prefix`.
- `src/index.js` is the entry (Discord client, intents, cron). `src/werewolf-bot.js` is a router - a big `switch` over command names plus lazy service clients (OpenAI, S3, OpenSearch, all optional and conditional on env vars). All real logic lives in `src/handlers/*.js`. New commands: add a `case` in werewolf-bot.js and implement in the appropriate handler.
- Daily member sync cron runs at **4 AM UTC** (`0 4 * * *`) and only in `NODE_ENV=production`.
- Two test systems:
  - `npm run test:unit` (from `bot/`) - Jest, tests in `bot/src/tests/`, mocks in `bot/src/tests/helpers/` (mock-discord, mock-db, bot-factory). This is the suite to run and extend.
  - `npm test` runs `bot/test/test-bot.js`, a legacy connectivity check against real Discord/Postgres. Not a unit test suite.
- `src/database.js` loads env from the first existing of `database/.env`, `.env`, `bot/.env` (dev only) so the bot and migrations always see the same `DATABASE_URL`. `DATABASE_URL` is required; the `PG_*` variables are deprecated. Supabase TLS is auto-relaxed in dev when the URL looks like Supabase; override with `DATABASE_SSL_REJECT_UNAUTHORIZED`.
- **Verify bot changes end to end with `e2e/`** (`npm run e2e -- ...`, see `e2e/README.md`). It runs real commands against Dave's Dev Deck with a local Docker Postgres and reports everything the bot posted and logged, including the `console.error` lines handlers otherwise swallow. Unit tests alone missed the `Wolf.help` 1024-char embed field crash; a single `run "Wolf.help"` would have caught it. After changing a command, run it there (as mod and with `--player`) before calling it done.
- Message activity: `recordMessageActivity` (`handlers/activity.js`, called from `messageCreate` in `index.js`) counts every human message in an active game's category into `message_activity`, in half-hour buckets tagged with game day and phase. `Wolf.ia` (default window only), `Wolf.speed_check`, `Wolf.ia_history` and `Wolf.silent` read it; they fall back to paging Discord when `games.activity_tracked_since` doesn't cover the window. The active game is cached per server for 60s, so anything that changes a game's status, day or phase must call `invalidateActivityGameCache`. The IA window start is `server_configs.ia_reset_time` (Eastern, on the hour or half hour).
- `Wolf.rollback` undoes only the most recent `Wolf.next`, from the snapshot `handleNext` writes to `games.last_next_snapshot`. `applyPhasePermissions` (game-phases.js) is the shared place both use to open/close channels for a phase.
- Active journals (`handlers/journal-active.js`, opt-in via `server_configs.active_journals`): players' journals move into an "Active Journals" category on signup and back on sign-out or `Wolf.end`. That category deliberately doesn't match the "Journals" naming scheme, so journal.js balancing ignores it. Moves use `lockPermissions: false` and are flagged so the journal auto-fix watcher skips them.
- Category ordering (new game category, journal categories) goes through `handlers/category-order.js`: one bulk `guild.channels.setPositions` computed from the current order. Don't chain `setPosition` calls on categories with absolute indexes; each move shifts the rest. Journal events log as `📔 [server name] ...`, including full category order before/after each reorder and every journal-category position change (Discord's audit log doesn't record positions). Grep the bot container logs for `📔` when journals misbehave.
- Journal rebalancing (automatic and `Wolf.balance_journals`) goes through `distributeJournals` in journal.js. It renames existing categories instead of creating new ones, and doesn't wait for renames (Discord allows about 2 per channel per 10 minutes). Always move journals with `moveJournalToCategory`: a plain `setParent` replaces the journal's permissions with the category's. Never loop over `permissionOverwrites.cache` while editing overwrites; each edit refills it and the loop may never end.
- Core channel names come from `games.channel_names` overrides (set in the dashboard during signups) over `CORE_CHANNEL_DEFAULT_NAMES` in game.js, mirrored by `CORE_CHANNELS` in `frontend/lib/database.ts`. Don't find core channels by name; use the ids on `games`.
- `Wolf.settings` has two kinds of keys: game settings (need a signup/active game) and server-wide ones on `server_configs` (`SERVER_SETTINGS` in channels.js: `ia_reset`, `active_journals`, `mod_chat`), which work without a game. `mod_chat off` stores the channel it is run in as `server_configs.mod_channel_id`; `Wolf.create` then skips the per-game mod chat and writes that channel into `games.mod_chat_channel_id`, so everything that posts to mod chat keeps working. Don't assume a game's mod chat is inside its category.
- SQLite (`bot/data/alive_mentions.db`) is only for @Alive mention rate-limiting (`alive-mention-detector.js`, gated by `ENABLE_ALIVE_MENTION_DETECTION`). Ephemeral state, not game data.
- The archive command (`Wolf.archive`) writes messages to the `archive_messages` table in the dedicated archive database (see Archives section), uploads Discord images to the hardcoded S3 bucket `stinkwolf-images` (message ID as filename), and optionally drops a JSON backup in `AWS_S3_BUCKET_NAME`.

## Archives: OpenSearch is legacy

Archive search was migrated from OpenSearch to Postgres full-text search on `archive_messages`. `docs/archives-search-system.md` is the authoritative doc. OpenSearch scripts in `bot/scripts/` and the OpenSearch client setup in werewolf-bot.js are leftovers from before the migration - don't build new features on them.

`archive_messages` lives in a **dedicated archive database**, not Supabase: an isolated Postgres 17 container on the Raspberry Pi (`ssh david@david`, `~/stinkbot-archive/`, container `stinkbot-archive-db`, host port 5433, reachable externally at `dcc-pi.duckdns.org:5433` with a self-signed cert). Both apps use `ARCHIVE_DATABASE_URL` for it (bot: `src/archive-database.js` → `this.archiveDb`; frontend: `archivePool` in `lib/database.ts`) and fall back to `DATABASE_URL` when unset. Everything else (`server_users` enrichment included) stays on the main database - archive queries must never join main-DB tables.

## Database (`database/`)

- Migrations are paired files: `<timestamp>_name.sql` + `.rollback.sql`. Create with `npm run migrate:create "description"` from `database/`. Never edit an applied migration.
- `database/current_schema.sql` is **generated** (`npm run schema:generate`) and can lag behind migrations. Regenerate it after adding migrations; when in doubt, trust the migrations directory.
- Schema highlights: `games` (status/phase/day, per-game dashboard password hash), `players`, `votes`, `game_channels`, `game_role` + `roles` (role catalog, per-server via `server_id`), `game_meta` (cross-night JSONB state), `game_speed`, `player_journals`, `server_configs`, `server_users` (member sync), `feedback`, `banned_users`, `admin_settings`, `night_action`, `message_activity` (live message counters). `games.winning_team` is set at `Wolf.end` / `Wolf.winner`. `game_channels.is_dead_wolf_chat` marks the optional `Wolf.wolf_dead` channel (same pattern as `is_couple_chat`).
- `votes` is a live working set - `Wolf.next` deletes all of a game's votes at phase change. `vote_history` is the durable append-only log (every vote/retract event, written by `logVoteAction` in voting.js); use it for anything that needs past days (e.g. `Wolf.lssv`).

## Frontend (`frontend/`)

- Next.js 16 App Router, React 19, TypeScript, Tailwind v4, shadcn/radix components in `components/ui/`.
- No ORM. `lib/database.ts` is the single service layer - server routes call its methods, which run raw `pg` queries. Add data access there, not inline in routes.
- Pages: `/game/[gameId]` (mod dashboard), `/roles` (role reference), `/archives` (message search) plus `/archives/speedwolf` and `/archives/baseball`, `/admin` (feedback triage, server roles).
- Archive scoping: `ArchiveScope` in `lib/database.ts` is `'main' | 'baseball' | 'speedwolf'`; each scope has its own `/api/archives[/<scope>]/{search,navigation}` routes over the shared handlers in `lib/archive-search.ts`, and all three render the same `components/archive-browser.tsx`. Baseball is one hardcoded `category_id`; Speedwolf's category ids are read from `games` on the **main** DB (`server_id = '1515786983484690654'`, cached 5 min) so new games need no code change. `main` excludes both. Speedwolf is linked from the browser's header menu (`ARCHIVE_LINKS`); baseball is deliberately not.
- Auth: per-game moderator sessions. Game password is scrypt-hashed in the DB; sessions are HMAC-signed cookies (`lib/game-auth.ts`, requires `GAME_TOKEN_SECRET`). Admin routes have their own auth under `app/api/admin/`.
- Design system: dark-only "Moonwatch" theme, tokens in `app/globals.css`. Use token classes (`bg-background`, `bg-card`, `text-muted-foreground`, `border-border`) - never hardcoded Tailwind colors. Alignment color convention: blue = town, red = wolves, amber = neutral (e.g. `text-blue-500 dark:text-blue-400`). `html.dark` is set permanently in `layout.tsx`; the game page toggles it for day/night flavor, so keep `dark:` variants working.

## Infra

- Bot runs as a Docker container on an Oracle VM (`ssh stinkbot`), image `ghcr.io/davidarico/stinkbot:latest`. CI (`.github/workflows/bot.yml`) builds amd64+arm64 on pushes to `main` touching `bot/`, then auto-deploys by triggering `/home/ubuntu/deploy_stinkbot.sh` on the VM (env comes from `/home/ubuntu/stinkbot/.env`).
- Frontend on Vercel; main database on Supabase; message archive database on the Raspberry Pi (see Archives section).
- `FAIL-OVER.md` is a **plan** (Raspberry Pi as primary, Oracle VM as standby with a Supabase sync replica). None of it is implemented yet - `scripts/sync-to-supabase.js` and `heartbeat.sh` don't exist.

## Feedback loop

Players submit feedback via `Wolf.feedback`, which lands in the `feedback` table. Each submission also DMs David (`notifyFeedbackOwner` in `bot/src/handlers/utils.js`; recipient is `FEEDBACK_NOTIFY_USER_ID`, defaulting to his user ID). A failed DM is logged and never fails the submission. `FEEDBACK.md` has two parts: a hand-maintained **Development Roadmap** at the top (the curated to-do list - work from this; when an item ships, remove it there and resolve the underlying `feedback` rows with the CLI below), and below a marker line, a raw snapshot of the `feedback` table regenerated by `scripts/regenerate-feedback-md.py` (needs `psql` and `DATABASE_URL`, same env-file lookup order as the bot). The script preserves everything above the marker, so the roadmap survives regeneration.

Resolve feedback with `npm run feedback:resolve -- <id> [<id> ...] [--note "text"] [--dry-run] [--no-dm] [--json]` from the repo root (`bot/scripts/resolve-feedback.js`, logic in `bot/src/feedback-resolver.js`). It DMs the submitter (their original feedback quoted, plus the optional note), then deletes the row. Never delete `feedback` rows by hand. These DMs reach real players, so show the user the `--dry-run` output and wait for approval before a real run. Use `--no-dm` for spam, duplicates, or non-actionable items. A failed DM (closed DMs, no shared server) leaves the row in place and exits 1. `--json` keeps stdout machine-readable (logs go to stderr). It needs `DISCORD_TOKEN` for the production bot, read from `bot/.env`.

When writing a `--note`, keep it as short as possible so it doesn't read like AI wrote it. The DM already quotes the feedback, so don't restate it. If the request was simply added, the note is just "Added this". Only add more when there's something the player wouldn't know (a catch, a different approach). Use short, plain sentences. No em dashes, no long or complex sentence structure.

## Conventions

- Commit messages are short imperative phrases ("Fix Journal Issues", "Add Password to Param").
- Bot code is plain CommonJS JavaScript; frontend is TypeScript. Match what's there.
- The bot logs use emoji prefixes; that's the existing style in bot logging, leave it be.
