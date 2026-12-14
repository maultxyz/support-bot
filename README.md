# support-bot

A Discord support bot for **forum channels** that syncs support and feature requests to **GitHub issues** in both directions. It's built with [discord.js](https://discord.js.org) and [Hono](https://hono.dev) and runs in Docker, for example on [Coolify](https://coolify.io).

## Features

- **Configured from Discord.** Use `/setup forum add` to register any number of support or feature-request forums, and `/setup staff add` to choose which roles count as staff. Neither needs env vars.
- **A repo per forum.** Each forum can file issues into its own GitHub repo (`/setup forum add … repo:owner/name`), so one bot can serve several projects or servers. Forums without one use `GITHUB_OWNER`/`GITHUB_REPO`.
- **Status tags.** New support posts are tagged `Open` until they're linked to an issue or closed. Posts linked to an issue are tagged `Pending` while the issue is open, `Added` when it's closed as completed, and `Rejected` when it's closed as not planned or a duplicate. The bot never changes post titles.
- **Closing reasons.** Every closed post is tagged with why it was closed: `Resolved` (answered or solved), `Added` (fixed or implemented), `Rejected` (won't be done), or `Stale` (the author stopped replying and nothing was resolved; leaves a linked issue open). When staff press **Mark resolved**, they pick the reason from a private menu. A post's author can close it themselves, but only as `Resolved`. Closed posts are locked: only the author or staff can reopen one. Discord doesn't let members press buttons or write in a locked post, so the author runs `/reactivate` in any other channel and picks the post; staff use the **Reactivate** button on the closing message (or just reply in the post). Everyone else is pointed to make a new post.
- **Forum-based support.** Every new post in a registered forum gets a welcome message with **Track on GitHub** and **Mark resolved** buttons.
- **Possibly related issues.** The welcome message lists up to 3 existing issues in the forum's repo whose titles share keywords with the new post, with a link to the Discord post each one is tracked in.
- **Asking for missing details.** If a new post's text is under 200 characters, the welcome message lists a few questions and adds an **Add details** button. The author (or staff) answers them in a form, and the bot posts the answers in the post. They're included in the GitHub issue when one is created, or added as a comment if the post is already linked. Support forums ask for the version, platform, steps to reproduce, and what happened compared to what was expected. Feature forums ask nothing by default. Change a forum's questions (up to 5) with `/setup forum details`.
- **Topic tagging prompt.** If a new post has no topic tag yet, the welcome message includes a menu of the forum's tags (e.g. `3D Model`, `Web`, `Server`, `Discord`). The author or staff pick up to 4, and the bot applies them. Topic tags are simply the forum's own tags, managed in the forum's Discord settings. The bot's status tags and any moderated tags are left out.
- **Discord → GitHub**
  - Staff turn a post into a GitHub issue. The post's title becomes the issue title, its first message and attachments become the issue body, and the issue is labelled by request type plus the post's topic tags (e.g. `enhancement`, `3D Model`, `Web`).
  - `/issue link <number>` attaches a post to an issue that already exists. Labels the issue already has become topic tags on the post, where the forum has a tag with the same name.
  - Topic tags added to a linked post later become labels on its issue. Removing a tag in Discord doesn't remove the label, so triage done on GitHub isn't undone. GitHub creates any label that doesn't exist yet.
  - Replies in a linked post are mirrored as issue comments. Editing a reply on Discord rewrites its comment (marked *edited*), and deleting it deletes the comment.
  - Editing the post's first message updates the post's text in the issue body. Only that part is replaced, so anything maintainers added to the body stays.
  - Closing a linked post as staff also closes its issue. `Rejected` closes it as *not planned*, and the other reasons close it as *completed*.
- **Votes on feature requests.** Each member who reacts to a feature request's first message counts as one vote (the author and bots don't count). The total is kept in a `👍 N votes on Discord` line at the end of the linked issue's body, and the most-voted open requests appear in `/stats`.
- **Unanswered-post alerts.** With `/setup alerts on`, the bot posts in a staff channel (optionally pinging a role) when a post has gone a set time without a reply from staff. Staff replies on Discord and comments on the linked GitHub issue both count.
- **Closing inactive posts.** With `/setup autoclose on`, a support post closes on its own when staff replied last and the author hasn't answered for the set time. The author is pinged with a warning first: a day before the post closes, or halfway through the wait if that's shorter. A post never closes without that warning, and a new staff reply starts the wait over. When the time is up, the bot posts a closing message that tells the author to run `/reactivate` if they still need help (with a **Reactivate** button for staff), tags the post `Resolved`, and closes and locks it. Feature requests and posts linked to a GitHub issue are never closed this way.
- **Who's handling a post.** The first staff member to reply to a post on Discord (or answer it with `/faq`) is recorded as handling it. `/stats` counts posts per staff member, and a member's post history shows who handled each one.
- **Stats.** `/stats` shows new and closed posts, closing reasons, open and unanswered counts, first-response and time-to-close medians, posts handled per staff member, top topics, and most-voted feature requests.
- **Staff notes and member history.** `/notes user:@someone`, or right-clicking a member and choosing *Apps → View notes*, shows the private notes staff have written about them and their post history: how many posts they've opened, and the latest ones with how each ended and who handled it. Only staff can open it, and only the person who ran it sees the reply. Notes are added with the `add` option or the **Add note** button and deleted from a menu.
- **Announcements.** `/announce post` opens an announcement builder that only you can see, with a live preview. **Title** sets the author line, title (optionally a link) and a thumbnail next to it. **Add text**, **Add images/videos** and **Add divider** add blocks to the body, and each form has a **Position** menu, so text, images, videos and dividers can go in any order. A block of images and videos holds up to 10, uploaded (up to the server's upload size limit) or linked, and shows them as a gallery. Picking a block from the menu changes, moves or removes it. **Footer** sets the last line and whether it shows the posting time, and a menu sets the accent color (presets or any hex). An announcement can have up to 15 blocks and 3,500 characters of text. **Post** sends it to the chosen channel, optionally pinging a role, and in announcement channels `publish:true` also sends it to servers that follow the channel. `/announce edit` opens an existing announcement in the same builder (announcements posted as plain embeds by early versions can't be opened; post a new one instead). Drafts live in memory: they're lost if the bot restarts or after an hour without changes.
- **FAQ.** Everything runs through `/faq`. Run it with nothing filled in to open a panel, visible only to you, that explains each button and lists the entries, most asked first. **Generate** reads the support forums' history straight from Discord, including posts from before the bot was added: the posts tagged `Resolved` from the last few days you choose (or every post someone replied to). It sends the conversations to Claude (labelled only as Asker, Staff, or Member, without usernames) along with the questions already in the FAQ. New questions become new entries; posts asking a question the FAQ already answers are counted toward that entry. Entries are ordered by how often they're asked: the posts that asked them plus the times staff sent them. **Merge** has Claude combine duplicates (adding up their counts) and keep only the most asked and most important entries, after a preview with **Apply** and **Cancel**; it won't apply if the FAQ changed in the meantime. **Add entry** and picking an entry from the menu open a form with the question, answer, and category; an entry can also be deleted there. **Publish** posts the whole FAQ to a channel, or one post per question in a forum (applying a forum tag that matches the category, if there is one). **Download** gives you `FAQ.md`. To answer a post, run `/faq` inside it and choose an `entry`: with nothing typed, it suggests the entries that best match the post's title and first message. The bot posts the entry, pings whoever opened the post, and counts it as a staff reply. Only Generate and Merge need `ANTHROPIC_API_KEY`.
- **GitHub → Discord** (via webhook)
  - New issue comments are posted into the thread.
  - When someone is assigned to the issue, the bot posts that they're working on it.
  - A label added to or removed from the issue does the same to the post's topic tag with that name, if the forum has one. Status tags and moderated tags are never changed this way.
  - When the issue is closed, the bot posts a notice, swaps the tag to `Added` or `Rejected`, and closes and locks the post like any other close (with the **Reactivate** button). If it was completed, the notice links the pull request or commit that closed it and pings the post's author.
  - When a release is published, the bot finds the issues it ships (mentioned in the release notes directly, or closed by a pull request the notes mention) and tells each linked post which release it's in, pinging the author.
  - When the issue is reopened, the bot reopens and unlocks the post and sets the tag back to `Pending`.
- **No echo loops.** Comments the bot writes on GitHub carry a hidden marker, and issue closes the bot triggers itself are skipped, so nothing gets mirrored twice.

## Commands

| Command | Who | What it does |
| --- | --- | --- |
| `/setup forum add <channel> <type> [repo] [create_tags]` | Manage Server | Register a forum as support or feature requests, filing issues into `repo` (`owner/name`; defaults to `GITHUB_OWNER`/`GITHUB_REPO`). Run it again to change the type or repo. Checks the bot's permissions and creates missing tags |
| `/setup forum remove <channel>` | Manage Server | Stop managing a forum |
| `/setup forum details <channel> [reset]` | Manage Server | Open a form to set the questions short new posts are asked (up to 5; leave all empty to stop asking). `reset:true` goes back to the defaults |
| `/setup staff add <role>` | Manage Server | Make a role support staff |
| `/setup staff remove <role>` | Manage Server | Remove a role from support staff |
| `/setup alerts on <channel> <after_hours> [role]` | Manage Server | Alert in `channel` when a post has had no staff reply for `after_hours`, optionally pinging `role` |
| `/setup alerts off` | Manage Server | Stop unanswered-post alerts |
| `/setup autoclose on <after_days>` | Manage Server | Close support posts whose author hasn't replied to staff for `after_days`, after pinging them with a warning |
| `/setup autoclose off` | Manage Server | Stop closing inactive posts |
| `/setup show` | Manage Server | Show the registered forums and their repos, staff roles, alert and auto-close settings |
| `/issue create [type] [title]` | Staff | Create a GitHub issue from this post |
| `/issue link <number>` | Staff | Link this post to an existing issue |
| `/issue unlink` | Staff | Remove the link (the issue is left untouched) |
| `/issue status` | Staff | Show the linked issue's state, labels, and assignees |
| `/stats [days]` | Staff | Support activity for the last `days` (default 30), shown only to you |
| `/announce post [channel] [ping] [publish]` | Staff | Open the announcement builder, then post to `channel` (default: the current one). Pinging @everyone or a role that isn't mentionable needs **Mention Everyone** in that channel |
| `/announce edit <message>` | Staff | Open an announcement posted with `/announce post` in the builder, given its message link. Saving doesn't ping anyone again |
| `/faq [entry] [user]` | Staff | With `entry`, answer the current post with that FAQ entry, pinging `user` (default: whoever opened the post). Suggestions match the post. With nothing filled in, open the FAQ panel to generate, merge, add, edit, delete, publish, or download entries |
| `/notes user [add]` | Staff | Show the private staff notes about `user` and their post history, only to you. With `add`, save that note first. **Add note** opens a form, and the menu deletes a note after you confirm |
| *Apps → View notes* (right-click a member) | Staff | Same as `/notes user` for that member |
| `/reactivate <post>` | Post author or staff | Reopen a closed post from any other channel. `post` suggests your own 10 most recently closed posts; a link to the post works too |
| `/resolve [reason] [close_issue]` | Post author or staff | Close the post and tag it with the reason: **Resolved** (default), **Added**, **Rejected**, or **Stale**. Only staff can choose Added, Rejected, or Stale. Staff also close the linked issue (default `true`) |

**Staff** means members with a role added through `/setup staff add`, plus anyone with **Manage Threads** (so moderators work before any roles are set up). Staff can use `/issue`, `/stats`, `/announce`, `/faq`, and `/notes` and resolve any post. Everyone can see `/issue`, `/stats`, `/announce`, `/faq`, and `/notes`, but the bot rejects non-staff when they run them. `/setup` is hidden from members without Manage Server. To change that, go to *Server Settings → Integrations*.

## Setup

### 1. Discord application

1. Create an application at <https://discord.com/developers/applications> and add a **Bot**.
2. Under **Bot → Privileged Gateway Intents**, enable **Message Content Intent**. Without it, Discord refuses the connection and the bot exits with `Used disallowed intents`. Once the bot is in 100 or more servers, Discord requires verification before it grants this intent.
3. Invite the bot to a server. On startup the bot prints a ready-made **invite link** in its logs. To build one by hand, use the `bot` and `applications.commands` scopes and these permissions: View Channels, Send Messages, Send Messages in Threads, Embed Links, Attach Files (for `/announce` images and videos), Read Message History, **Manage Threads** (needed to archive posts and edit their tags), and Manage Channels (lets `/setup forum add` create missing tags; optional if you create them yourself).**Manage Channels** is optional: it lets `/setup forum add` create the `Pending`, `Added`, `Rejected`, `Resolved`, and `Stale` tags for you. The status tags and `Stale` are created as moderated, so only staff can apply them by hand.
4. To let other people invite the bot, leave **Public Bot** on under *Bot*. To keep it to servers you invite it to, turn it off.
5. Once the bot is running, run `/setup forum add` for each forum. The reply tells you if the bot lacks permissions in that forum. Then run `/setup staff add` for each support role.

### 2. GitHub

1. Create a **fine-grained personal access token** limited to the repos the bot files into, with **Issues: Read and write**, **Pull requests: Read**, and **Contents: Read**. The last two let the bot say which pull request or commit fixed an issue and which release shipped it; without them, those notices are left out. Issues and comments will appear under that account, so a dedicated bot account looks cleanest.
2. In each repo (or once for the whole organization), go to *Settings → Webhooks → Add webhook*:
   - **Payload URL:** `https://<your-domain>/webhooks/github`
   - **Content type:** `application/json`
   - **Secret:** the same value as `GITHUB_WEBHOOK_SECRET`
   - **Events:** *Let me select individual events* → **Issues**, **Issue comments**, and **Releases**

### 3. Configure

Copy `.env.example` to `.env` and fill it in. See that file for what each variable does.

### 4. Run locally

```sh
npm install
npm run dev
```

Requires Node.js 22.13 or newer (it uses the built-in `node:sqlite`). To receive GitHub webhooks locally, expose port 3000 with a tunnel such as `cloudflared` or `ngrok`.

## Deploying on Coolify

**Option A: Dockerfile (simplest)**

1. *New Resource → Public/Private Repository*, then pick this repo and choose the **Dockerfile** build pack.
2. Set **Ports Exposes** to `3000` and assign a domain. The domain is what GitHub's webhook calls.
3. Under *Persistent Storage*, add a volume mounted at **`/app/data`**. This holds the SQLite database of forums, staff roles, and thread ↔ issue links. Without it, all of these are lost on every redeploy.
4. Add the variables from `.env.example` under *Environment Variables*.
5. Deploy. Coolify uses the image's `HEALTHCHECK`, which calls `/health` and returns 200 once the bot is connected to Discord.

**Option B: Docker Compose.** Choose the **Docker Compose** build pack instead. `docker-compose.yml` already declares the volume, and Coolify will list every variable for you to fill in.

> Run only **one** instance. Running two means two gateway connections, and every event gets handled twice.

## HTTP endpoints

| Route | Purpose |
| --- | --- |
| `GET /health` | `200` when connected to Discord, `503` otherwise |
| `POST /webhooks/github` | GitHub webhook receiver (HMAC-SHA256 verified) |

## Project layout

```
src/
  index.ts           boot: Hono server + Discord login + graceful shutdown
  config.ts          env validation (zod)
  db.ts              SQLite store: thread ↔ issue links, forums, staff roles, posts, server settings, FAQ entries, member notes
  github.ts          Octokit helpers
  sync.ts            Discord → GitHub logic (create/link/resolve/mirror)
  tracking.ts        post tracking, votes, unanswered alerts, inactive-post closing
  github-events.ts   GitHub → Discord webhook handling
  faq.ts             Claude API call that turns resolved threads into FAQ entries
  server.ts          Hono routes
  discord/
    client.ts        gateway client + event wiring
    commands.ts      slash command definitions/registration
    interactions.ts  slash command + button handlers
    setup.ts         /setup: forums, staff roles, alerts, auto-close
    details.ts       "Add details" questions on short posts
    stats.ts         /stats
    reactivate.ts    /reactivate and the Reactivate button
    announce.ts      /announce
    faq.ts           /faq actions: generate, merge, publish, send, entry suggestions
    faq-panel.ts     /faq panel: buttons, entry menu, forms
    notes.ts         /notes: private staff notes about members
    util.ts          tags, permissions, embeds
```

## Notes

- Attachments are linked from the issue as Discord CDN URLs. These links can expire, so for long-lived issues, re-upload important screenshots to GitHub.
- Slash commands are registered globally on startup, so they work in every server. Each server has its own forums, staff roles, and alert settings, set up with `/setup`. Each forum files into its own repo, or the one set by `GITHUB_OWNER`/`GITHUB_REPO`.
- Edits only follow what this version mirrored: replies mirrored by older versions keep their original comment, and first-message edits only reach issues this version created (issues linked with `/issue link` or created earlier have no marked section to replace).
- Alerts, auto-close, `/stats`, and member post history only know about posts created while the bot was running, and who handled a post is only recorded from this version on. Alerts also skip posts more than a week old, so turning them on doesn't flood the channel.
- When the bot is removed from a server, that server's forums, staff roles, issue links, post history, member notes, and settings are deleted. The GitHub issues themselves are left alone.
