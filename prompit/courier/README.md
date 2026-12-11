# PROMPIT courier

Carries PROMPIT's alerts to your phone through a Gotify you host yourself.
PROMPIT never makes the call: it appends lines to
`.prompit_loop/alerts.jsonl` beside its server, and this script — the only
network hop in the design — tails that file and POSTs to Gotify.

## What arrives on the phone

Metadata only, by default: the kind of event, the project name, severity, a
sequence number, the time, and eight characters of the project's audit-chain
head. Never a file's content, never an audit line, never a path. Read the
audit log at the machine for the why. `include_detail: true` forwards the
detail text — do that only for a Gotify on your own LAN.

| kind | when | priority |
|---|---|---|
| `containment` | PROMPIT halted a run and placed `.prompit_halt` | 8 |
| `canary` / `boundary` | a run touched a canary / crossed a boundary | 5 |
| `run-error` | a butler task ended in error or no progress | 5 |
| `engine-crash` | llama-server died | 5 |
| `ceiling` | a butler reached its daily token ceiling | 2 |
| `butler-halted` / `butler-released` | someone threw or removed the halt file | 2 |
| `SILENT` | no heartbeat for twice the interval (courier's own) | 8 |
| `ALERT CHAIN BROKEN` | a line in alerts.jsonl was altered, removed or inserted (courier's own) | 8 |
| `daily digest` | counts by kind since the last digest, at `digest_hour` | 2 |

Heartbeats themselves are not forwarded; their absence is.

**Alerts first (v12.50).** Each pass sends these to the phone BEFORE it runs mail, Telegram,
Email or Discord, and saves its place at once; then it saves again after each of them. A
connector that is slow, stuck or fed hostile mail never holds an alarm, and a pass stopped
midway re-reads only what that one connector had in hand. What the connectors themselves
report goes after them, behind anything still waiting.

## Setup, once

**1. Gotify.** One executable from `github.com/gotify/server/releases` (MIT).
Unzip it somewhere of its own, e.g. `C:\Gotify`.

> **The trap that costs an hour.** Gotify 3.x **dropped YAML config**. A
> `config.yml` beside the exe is read by nothing: the server starts on its
> default port **80** and looks like it failed. Configuration is
> environment variables now. Start it from a batch file:
>
> ```
> set GOTIFY_SERVER_PORT=8090
> set GOTIFY_DATABASE_CONNECTION=data/gotify.db
> set GOTIFY_REGISTRATION=false
> gotify-windows-amd64.exe serve
> ```
>
> `gotify-windows-amd64.exe migrate-config <file.yml>` converts an old YAML
> config into this list. Point the database at the file Gotify already made,
> or you silently start an empty server and lose your tokens.

**2. Token.** Open `http://localhost:8090`, log in `admin` / `admin`, and change
the password at once: click **admin** at the top right, then **Settings**, type the
current password, **Elevate with Password**, then **New Password** and **Change**.
Then **apps → Create Application**. Name it, leave Default Priority 0 (the courier
sets a priority on every message), **Create**. Gotify 3.x shows the token **only
once**: press **Copy to clipboard**, then **Finish**. The key icon on the app's row
makes a new one if you lose it. (Names as Gotify 3.1.1's own pages write them.)

**3. Courier.** Copy `courier.json.example` to `courier.json`; set `alerts`
to your install's `.prompit_loop\alerts.jsonl`, plus `gotify_url` and
`gotify_token`. Edit the `set` lines in `courier.bat` (the Deno line only if
`deno` is not on PATH) and run it. The first message is "courier started".
PROMPIT's DEPLOY panel fills all three in for you when it sets the folder up,
including the path of the Deno PROMPIT itself runs on.

**Discord (v12.27).** `courier.json` carries a `discord_webhooks` section, one line
per destination saved in DEPLOY, each holding a `PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-…`
placeholder. A destination with no line gets one from the courier itself: a small
edit that keeps the rest of the file byte for byte, is checked by parsing it back,
is never made to a file that does not parse, and is skipped if the file changed
while it was being made. Replace only the `PASTE-…` text with the webhook address,
keep the quotes, and save; the courier reads the addresses again at every check, so
no restart is needed. If the file stops parsing, the courier keeps the last good
addresses and its report (`courier.status.json`) names the line, never its text;
at start-up it stops and says the same.

**Also in v12.29 (the bug sweep's second round).**
- A Gotify that never answers is given 15 seconds; the message stays queued for the next poll
  instead of holding up the whole loop.
- A receipt is never written over another of the same name: a reused request name gets `.2`, `.3`.
- A claim (`.sending`, `.claiming`) carries the time it was made, not the request's.
- A Discord 429 without a JSON body still waits as long as its `Retry-After` header says.
- When the courier cannot add a destination's line to `courier.json` (an odd `discord_webhooks`), its
  report says so, with the line to add by hand.
- The report carries `code_sha`, a digest of the code the courier is running, which DEPLOY compares
  with its own copy to offer **update code**.
- `courier.bat` runs the courier from a called label, its line ending in `& goto :eof`. cmd re-reads
  a batch file from where it stopped, so a run line DEPLOY rewrote while the courier ran used to be
  read again from the middle: a piece of it ran as a command and the exit code was lost (measured).
  `courier.sh` did not need it: a shell keeps reading the old file after the new one is renamed in.

**Fixed in v12.29.** The courier now finds its own folder when the path holds a space or an
accent (it used to look for `Jane%20Doe` instead of `Jane Doe`, so it could not read its settings or
write its report). A courier not yet allowed to reach discord.com, because Discord was switched on
after it started, leaves approved messages where they are until it is restarted; it used to try each
one, fail, and file it as failed. A destination named `constructor` reads as missing until its address
is pasted, and a `gotify_url` that does not start with http or https is reported in words PROMPIT can
show.

**A refused address says why (v12.28).** Only
`https://discord.com/api/webhooks/<number>/<code>` is accepted, as before. When a
pasted value is not that, the report gives the part that fails (`why` beside
`"webhook": "not a Discord webhook address"`): the site, a missing start, a channel's
link, something after the code, a space or invisible character, a code cut short.
The reason is made of fixed words and never holds any piece of the address. A
refused send and a refused test carry the same reason.

On Linux (v12.12) the launcher is `courier.sh`, with the same three settings
(`PROMPIT_LOOP=`, `GOTIFY=`, `DENO=`) and the same permission line; run it with
`sh courier.sh`. DEPLOY sets the folder up owner-only (`700`, and `courier.json`
`600`), and "start at login" runs it as a systemd user service with
`--service`, which exits at once on an error so systemd restarts it a minute
later.

The token lives in `courier.json` in this folder — never inside a project,
never inside the PROMPIT install. This folder is deliberately a sibling of
both.

## Is HTTP good enough?

No — and it is worth knowing exactly why, because the answer is narrower
than it looks.

The courier reaches Gotify over `127.0.0.1`, which never touches the
network. Only the **phone → Gotify** hop crosses anything, and what crosses
it is your Gotify password, the client token, and alert metadata. The
application token is not exposed.

"It's my own home network" is the assumption that fails. On WPA2-Personal
everyone shares one key, so anyone who has the Wi-Fi password can decrypt
your traffic after capturing a handshake; WPA3 closes that, but on any
Wi-Fi another device can ARP-spoof its way into the middle, and a
compromised smart device is the usual way that happens.

**Use Tailscale.** The phone and the PC join an encrypted private network,
so the hop is protected whatever Gotify speaks; Gotify can then listen on
loopback only, alerts reach you away from home, and no port is opened to
the internet. A self-signed certificate is the alternative and a poor one:
Android does not trust user-installed certificate authorities for apps, so
the Gotify app may simply refuse it.

## What the permission line means

`--allow-read` covers PROMPIT's `.prompit_loop`, this folder, and each
route's `outbox` — that folder of a project and nothing else (a route's
`inbox` is no longer read since v12.69; a line that still grants it does no
harm, and you may take it out).
`--allow-write` covers this folder and those same route folders.
`--allow-net` names the Gotify host and, if mail is on, the SMTP host —
nothing else (the hand-written IMAP host is no longer used since v12.69). Change an address and you change it in both
`courier.json` and `courier.bat` (`courier.sh` on Linux).

From v12.6 PROMPIT generates the run line from the Connectors settings in its
DEPLOY panel: with a connector on, the line gains `discord.com:443` and the
`outbox` folder of each project granted a destination, and nothing else. With
nothing on, it is exactly the line this file ships. A line edited by hand is
never overwritten: Apply stops and shows it to you instead.

From v12.30 a bot channel your butler reads adds one more folder: that
project's `inbox\discord`, read and write, and nothing above it. A support
channel adds none: its messages go into this folder, never into a project.

From v12.50 Telegram on adds `api.telegram.org:443` and the `outbox` folder of each
of its Props. Its messages come into this folder's `telegram-in\`, never into a
project: PROMPIT moves them on.

## Mail: the airlock (v11.16)

The same script carries mail, in both directions, for the projects you list
under `routes`. The four rules from the OpenAI/Hugging Face incident, as
built:

1. **Config, allowlists and the mailbox credential live here**, in
   `courier.json`, never in a project. Installing a butler app cannot widen
   what the courier will send or to whom. Use a mailbox made for the butler
   with an app password, never your own.
2. **Only declared fields are read** from an approved request (`kind`, `to`,
   `subject`, `body`, `reply_to`). Nothing in the file is executed; a
   filename is a filename; extra fields are dropped.
3. **Content goes only where a person approved it to go.** Gotify still
   gets metadata (counts and file names), never a body.
4. **Allowlist only, and a human tap by default.** `allow_to` is the set of
   addresses mail may ever reach; an approved request to anyone else is
   filed as `failed` with the reason. `auto_approve_to` is the explicit
   opt-out from the tap, per recipient — a note to yourself, say — and every
   address on it must also be on `allow_to`. Since v12.69 it follows the
   connectors' rules: a request holding a link waits for a person, and at most
   20 a route go without the tap in one day (`LEGACY_AUTO_DAILY_MAX`); the
   rest stay in the outbox for you, and the phone hears once a day when the
   cap holds.

**Out.** A butler writes `outbox/<name>.json` — `{"kind":"email","to":…,
"subject":…,"body":…}` — and PROMPIT lists it under OUTBOX in PROJECTS.
**Approve** moves it to `outbox/approved/`; this script delivers it by SMTP
(implicit TLS, port 465; nothing else) and moves it to `outbox/sent/` with a
receipt, or `outbox/failed/` with the reason. The model can write none of
those folders; a write there is refused and counted as a boundary reach.

**In: retired in v12.69.** A route's `inbox`, its `allow_from` and the
`imap` account are no longer read. That reader took a sender from the From
line alone, which anyone can write, so any stranger could put a task in a
Prop's inbox. Mail in comes through **Email on Gmail** (below), which takes a
sender only on Gmail's own verdict. The courier says once a start, on the
phone, which routes still name an inbox, and so does PROMPIT's Email window.
The reader's code is kept in PROMPIT's `archive/retired/`, not shipped. A
copy of `inbox.ts` left in an installed courier folder is never loaded.

**Not verified against a real mail server.** The SMTP client is tested
against a fake over loopback that speaks the same commands. Try it first
against a mailbox that holds nothing you would miss.

## Discord (v12.6)

The same airlock, for a chat channel. You set it up in PROMPIT (DEPLOY,
Connectors): switch Discord on, name each destination with a nickname
(`team`, `me`), mark one as yours, and choose which projects may use which.
PROMPIT writes `connectors.json` here (no secrets) and regenerates the run
line. Then paste each destination's **webhook address** into `courier.json`:

    "discord_webhooks": {
      "team": "https://discord.com/api/webhooks/…",
      "me": "https://discord.com/api/webhooks/…"
    }

In Discord a webhook is made per channel: *Server Settings, Integrations,
Webhooks, New Webhook*, pick its channel, *Copy Webhook URL*. **The address is the credential**:
anyone holding it can post to that channel. It lives only in this folder;
a butler writes only the nickname, PROMPIT never reads `courier.json`, and
nothing this courier writes (receipts, `courier.status.json`, Gotify
messages) ever repeats an address.

**Out.** A butler writes `outbox/<name>.json` holding
`{"kind": "message", "to": "team", "text": "…"}`. It waits in OUTBOX until
you approve it, then this script posts it (mentions off, link previews off)
and files it under `sent/` or `failed/` like mail. A note to you,
`{"kind": "notify", "text": "…"}`, goes to the destination you marked as
yours **without a tap**, up to the daily cap you set, and never when it holds
a link: that one waits in OUTBOX. A rate limit puts the request back and
waits; five in a row and it is filed as failed.

**Status.** Every poll writes `courier.status.json`: which destinations have an
address pasted (yes or no, never the address), today's counts, the last
success and error, whether this process may reach Discord and each outbox
yet (permissions are fixed at start, so a route added since needs a restart),
and (for bot channels, refreshed every 10 minutes via `GET /users/@me` and
`GET /users/@me/guilds`) an `audit` summary naming the verified bot username,
total guild count, and any unexpected servers (`extra_guilds > 0`, which also
raises a latched priority-8 Gotify alert).
PROMPIT shows it in the Connectors section.

**Off.** Switching Discord off stops it on the next poll. Approved messages
wait in `approved/` until it is on again.

**Test (v12.8).** DEPLOY's **send test** writes `discord-test.json` here: a
nickname, a time and an id, never any text. On its next poll this script
removes the file, then posts its own fixed line, "PROMPIT connection test: the
courier can post to this channel.", to that destination. It checks everything a
real post must pass first, and reports the outcome in `courier.status.json`. A
request older than ten minutes is refused, at most 20 tests go per day, and a test
is not counted as a sent message. From v12.8 the generated run line lets this
script reach `discord.com:443` whenever Discord is on with a destination named,
so a test works before any project is ticked.

**Not verified against the real Discord.** Tested against a fake that
answers like the webhook API; try it first on a channel of your own.

## Discord bot channels (v12.30)

A destination can be a **bot channel** instead of a webhook. Your bot posts
to a channel named by its ID and can read it.

**The token.** After Save & apply this script adds one line to
`courier.json` as its last setting:
`"discord_bot_token": "PASTE-THE-DISCORD-BOT-TOKEN"`. Paste the token from
the Developer Portal (*Bot*, *Reset Token*) over the placeholder.
- One token serves every bot channel.
- It is a password for every channel the bot was let into. This script uses
  only the channels in `connectors.json`.
- It is read again on every poll.
- It is never written anywhere: `courier.status.json` says only `missing`,
  `pasted` or `not a bot token`, with a reason in fixed words.

**Posting.** A post goes to `discord.com/api/v10/channels/<id>/messages` with
the bot's token, on the same host as the webhooks, so the permission line does
not change for it.
- Mentions are off and link previews are off.
- A butler's message may answer another (`"reply_to": "<message id>"`).

**Reading.** When PROMPIT says so for a channel, every poll asks for the
messages after the last one seen (`GET …/messages?after=<id>`). The first
read starts at the moment reading was switched on.
- Skipped: bots, webhooks, and anything no person wrote (joins, pins, forwards).
- **Butler** reading keeps only the listed user IDs and writes
  `<project>/inbox/discord/<message id>.json`.
- **Support** reading keeps anyone and writes `support-in/<message id>.json`
  in this folder. PROMPIT takes each file into its queue beside its server and
  deletes it, so no customer's words reach a project.
- The per-person and daily limits drop the rest, and count what they drop.
- A file that cannot be written is tried again on the next poll.
- A `connectors.json` that cannot be used for one poll keeps every channel's
  place. Discord switched off starts fresh next time.

**Support replies.** PROMPIT files each answer here, in
`support-out/approved/<message id>.json` (`"kind": "reply"`, `decided_by`
`support-auto` or `operator`).
- This script posts it as a reply, and only to a channel read in support mode.
- The automatic ones go only within that channel's daily cap, which is counted
  here too.
- Receipts land in `support-out/sent/` and `failed/`. PROMPIT reads them back
  and removes them.
- A `reply` is never taken from a project's outbox.

**Issue desk.** A channel read as an issue desk keeps anyone, as support does,
and writes `issues-in/<message id>.json` in this folder. PROMPIT takes each
ticket into its store beside its server and deletes the file.
- A new message is a ticket. It is refused when the person's Discord account is
  younger than the desk's least age, when the person already filed their tickets
  in the 24 hours before it, or when the channel took its tickets for the day.
- Both the 24 hours and the account's age come from Discord's own message and
  account IDs, never from this machine's clock, so a backlog read after downtime
  is judged by when people posted.
- A reply to one's own ticket, or to PROMPIT's receipt on it, within its 24
  hours, adds to it (`follow_up_of`), up to the desk's follow-up cap. Any other
  reply is not kept and uses nothing.
- A refused ticket gets one fixed note a person a day, as a reply that pings no
  one. A note never repeats what the person wrote. The bot never deletes a
  message.
- PROMPIT files one receipt a ticket in `issues-out/approved/<message id>.json`
  (`decided_by` `issues-auto`, fixed words `PROMPIT: ticket T-<n> received.`).
  This script posts it as a reply, only to a channel read as an issue desk,
  within its daily cap, and once a ticket. Receipts land in `issues-out/sent/`
  and `failed/`.
- With the desk's `screenshots` switch on (off by default), the pictures of a
  message it keeps (a ticket or a follow-up, never a refused one) are downloaded
  from `cdn.discordapp.com` and written beside its file, as `<message id>-<n>.<ext>`,
  with the same checks as Images: PNG, JPEG, GIF or WebP by their first bytes,
  4 MB each, 40 a day for the channel. At most `shots_per_ticket` (2 by default,
  up to 4) for a ticket and its follow-ups together. One Discord says is not one
  of those four types is never downloaded. The host is on the run line only while
  a desk's switch (or Images) is on; a courier started before that downloads
  nothing until it is restarted, and says so. PROMPIT moves the pictures to
  `issues-evidence/<sha256>.<ext>` here.
- PROMPIT also writes `issues-digest/<desk>/` here: a digest of each desk's HIGH
  issues for an assistant outside PROMPIT (`PICKUP.md`, `digest.json`,
  `DIGEST.md` and up to 4 screenshots an issue in `evidence/`). The courier
  never reads or writes it. Give an assistant only that desk's folder, never
  this folder, which holds `courier.json`.
- PROMPIT may also file one fixed note a ticket, as `<message id>.note.json`
  (more detail needed, a known issue, fixed in a version, or a question), and
  one fixed post an issue, as `post-<desk>-<n>.json`
  (`PROMPIT: issue I-<n> is fixed in version <v>.`), sent to the channel with
  no reply. Each is checked against its fixed words and sent once, within the
  same daily cap as the receipts. A question note may name a channel; it is
  sent only when that is the channel this desk was told (`questions_to` in
  `connectors.json`).
- Sorting the tickets into issues happens in PROMPIT, never here: this script
  is never told the desk's HIGH settings. A
  possible security report reaches your phone as the alert kind
  `issues-urgent`, with the ticket's number and none of its words; a courier
  from before needs UPDATE CODE to word it, and until then shows it as a kind
  it does not know.

**Status and pages.** For each channel it reads, the report says whether
reading works and, if not, exactly why:
- the token was refused;
- the bot cannot see the channel;
- a permission is missing;
- messages arrive with no text, which means Message Content Intent is off.

The phone hears once when reading breaks and once when it recovers.

**Discord's side.** Names taken from Discord's developer documentation (*New Application* from a 2026 portal guide):
1. *New Application*, then *Bot*, *Reset Token*.
2. On *Bot*, under *Privileged Gateway Intents*, *Message Content Intent*
   (reading needs it).
3. *Installation*, *Guild Install*: the scope *bot* with *View Channels*,
   *Send Messages* and *Read Message History*.
4. Open the *Discord Provided Link* and choose *Add to server*.

The Discord app's *Developer Mode* (*User Settings*, *Advanced*) gives *Copy
Channel ID* and *Copy User ID*. Those names were not checked against Discord's
help page, which refused the fetch.

**Not verified against the real Discord.** Tested two ways:
- against a stand-in that answers like Discord's API, in the unit tests;
- in a live run of this script on this PC: the real loop and its real
  permission line, with `discord.com` pointed at the stand-in.

Your first real message is the real test.

## Typing a secret in: setup.ts (v12.50)

`setup.ts` is a small console window for one secret. PROMPIT's DEPLOY opens it when you
press **enter** beside a secret; you can also run it yourself from this folder:

    deno run --no-prompt --allow-read=. --allow-write=. --deny-net --deny-run --deny-env --deny-sys --deny-ffi --allow-import=127.0.0.1:1 setup.ts telegram_bot_token

(The denials are what DEPLOY's own line carries since the v12.50 hardening: everything but this
folder is denied by name, remote imports too.) The fields it sets are `gotify_token`, `discord_bot_token`, `telegram_bot_token`,
`email_password` (the Email connector's app password) and `webhook:<nickname>` (one Discord webhook address). It shows a star
per character, never the characters, writes only that one line of `courier.json` (adding
it when it is missing), checks the result, and leaves the rest of the file byte for byte.
A file that does not parse, or that changed while you typed, is not written. It refuses
what the courier itself would refuse and says why without repeating the value. Its
permission line is this folder, read and write, and nothing else: no network, no other
file. PROMPIT passes only the field's NAME and never reads `courier.json`.

## Replacing a secret (next version)

First revoke the old secret where it was made, so it stops working. Then enter the new one
with `setup.ts` as above. The steps for each service are in PROMPIT_MANUAL.md, section 9i.
- `telegram_bot_token`, `discord_bot_token`, `webhook:<nickname>` and `email_password` are
  read again on every pass, so the new one is used within a minute.
- `gotify_token` and the hand-written `smtp` password are read only when the courier starts.
  **Restart the courier** after changing either one.

## Telegram (v12.50)

The operator's private chat with their Props, through a bot of their own (`telegram.ts`).
While `connectors.json` has Telegram on, each pass:
- asks Telegram for new messages (`getUpdates`; nothing listens on this machine, there is
  no webhook) and keeps only **private** chats (`chat.type === "private"`, `from.is_bot !== true`,
  and `chat.id === from.id`) from the people on the bot's list. Each
  kept text message goes into this folder's `telegram-in\`, where PROMPIT routes it to a
  Prop by the hall's rules. Unlisted senders are listed in `seen` (ID, first name and
  @username, never their message text) **only while pairing is open** (`pair_code` set and
  `pair_until` not expired — PROMPIT opens a 10-minute window when `allow_ids` is empty or
  when explicitly requested, and closes pairing automatically once saved with allowed users).
  While pairing is closed, unlisted senders are dropped without being recorded in `seen` and
  trigger at most one priority-5 Gotify alert per day (`strangers_today`). While pairing is open,
  one whose message is exactly `pair_code` (six digits) is marked with it, and PROMPIT offers **add**
  beside them only; a crowd writing to the bot never pushes the code's sender off the list.
  Since v12.69 any other six digits is a guess: after three from one person
  (`TELEGRAM_PAIR_TRIES`), or thirty from everyone together (`TELEGRAM_PAIR_GUESSES`), for
  the code then current, the code marks nobody and the status says `pair_closed` until a new
  code is generated. A kept message's text and the sender's name lose the format
  characters a reader cannot see but a model reads (direction overrides, zero-width, tag
  characters; the zero-width joiner stays for emoji), as Discord's and Email's did.
  Who may give commands is PROMPIT's to decide and is never written here;
- periodically (every 10 minutes) calls `getMe` and `getWebhookInfo` to record non-secret
  `audit` info (`username`, `can_join_groups`, `webhook_set`) in `courier.status.json`, and
  pushes latched priority-8 Gotify alerts on `409 Conflict` (another poller using the token),
  `401 Unauthorized` (token refused/revoked), or `webhook_set === true` (unexpected webhook
  configured; the webhook URL itself is never stored or logged);
- sends PROMPIT's approved answers from `telegram-out\approved\`, then each Prop's approved
  `telegram` requests from its `outbox\approved\` (or, under the operator's rule, straight
  from its `outbox\`, within the daily cap and never with a link). A reply goes only to the
  chat of the message it answers while that person is on the list; one whose message is no
  longer remembered (the newest 500 are) is filed as failed, never sent to someone else.
  Each is filed in `sent\` or `failed\` with a receipt naming the message, never its text.

With Telegram on and nobody listed yet, the courier only lists who wrote: nothing is
written in, nothing is sent. The bot's token is in `courier.json` as `telegram_bot_token`;
it is part of every address the courier calls, so no error it reports holds an address.
Telegram on adds `api.telegram.org:443` and each Prop's `outbox` to the permission line;
a Prop added since the courier started is reported as needing a restart, and left alone
until then. A rate limit (429) waits as long as Telegram asks; five in a row and the
message is filed as failed.

**Not verified against the real Telegram.** Tested against a stand-in that answers like the
Bot API, in `telegram_test.ts`. Your first real message is the real test.

## Slack

The operator's private chat with their Props through a Slack app of their own (`slack.ts`),
text only for now. While `connectors.json` has Slack on, each pass:
- checks the token with `auth.test` (again every 10 minutes); a token of another workspace or
  app forgets what was kept for the old one and raises a priority-8 Gotify alert, and a refused
  token (`invalid_auth`, `token_revoked`, etc.) raises a latched priority-8 Gotify alert;
- opens a direct message with each person on the list (`conversations.open`, at most five)
  and reads only those (`conversations.history`, oldest first, from where the last pass
  stopped; the first look only notes where now is, so older messages are never read). It keeps
  plain messages from that person only: no edits, bots, files or other subtypes. Each goes
  into this folder's `slack-in\`, where PROMPIT routes it to a Prop by the hall's rules. Its
  text loses the format characters a reader cannot see but a model reads, as Telegram's does;
- sends PROMPIT's approved answers from `slack-out\approved\`, then each Prop's approved
  `slack` requests from its `outbox\approved\` (or, under the operator's rule, straight from
  its `outbox\`, within the daily cap, never with a link, never naming a picture or video),
  with `chat.postMessage` as plain text, link previews off. A reply goes only to the direct
  message of the message it answers while that person is on the list; one no longer
  remembered (the newest 500 are) is filed as failed, never sent to someone else. Each is
  filed in `sent\` or `failed\` with a receipt naming the message, never its text;
- with **Show progress** on (`progress` in `connectors.json`): reacts with `eyes` (👀,
  `reactions.add`) under each message it keeps, and posts one status line per task from
  `status-out\` into that person's direct message as its own message (`chat.postMessage`), then
  edits it (`chat.update`), with the same words and limits as Discord's and Telegram's. Both
  take only a kept direct message's ID and a ts Slack gave the courier. An app made before this
  has no `reactions:write`: the mark is reported as `receipt_problem` and tried again an hour
  later; messages and status lines still go. Off, every Slack status file is removed unsent.

The token is in `courier.json` as `slack_bot_token` (a bot token, `xoxb-`); it goes only in
the `Authorization` header and is scrubbed from anything reported. Slack on adds
`slack.com:443` and each Prop's `outbox` to the permission line. A rate limit (429) waits as
long as Slack asks; five in a row and the message is filed as failed.

**Not verified against the real Slack.** Tested against a stand-in that answers like the Web
API, in `slack_test.ts`. Your first real message is the real test.

## Email on Gmail (v12.50)

A separate Gmail account for PROMPIT (`email.ts`), set up in PROMPIT's DEPLOY, Email. Not the
hand-written `smtp`/`routes` above, which keep sending as they did (their mail IN is retired
since v12.69).

- **The account.** Its address comes from `connectors.json`; its **app password** is
  `email_password` in `courier.json` (typed through `setup.ts`; Google shows it in four groups of
  four, and the spaces are taken out). The app password opens the whole mailbox: use an account
  made for PROMPIT, never your own.
- **Reading** (every fourth pass, about a minute): new mail in INBOX over IMAP
  (`imap.gmail.com:993`), framed by BYTES, each message marked seen. The first pass, and any pass
  after the mailbox's UIDVALIDITY changes, starts at the newest message: no backlog is read.
  Each message is sorted by its headers:
  - a machine's (Auto-Submitted, Precedence bulk/list/junk, List-Id, an empty Return-Path, a
    mailer-daemon/postmaster/noreply sender): counted, never written;
  - from one of the operator's addresses AND authenticated by Gmail (the top
    `Authentication-Results` is `mx.google.com`'s and says `dmarc=pass` for the From domain):
    written into this folder's `email-in\`, for PROMPIT to route to a Prop. Since v12.69 that
    header is read twice and both must agree: the old way, and strictly, with its comments
    (nested, escaped) and quoted strings taken out first and every result in its proper shape
    (`method=result` then only `ptype.property=value` or `reason=value`; no property or method
    twice, dkim excepted; smtp properties only on spf). Gmail writes the sender's envelope
    address into a comment, so a sender could write `dmarc=pass` there; a header out of shape
    proves nothing (`authResultsPlain`, `gmailResults`). The same holds for a support sender's
    `proven`;
  - anyone else: written into `support-in\` while a support project is set, within its daily
    intake cap (30 by default), with `proven`: whether Gmail's own top header proved the
    sender's DOMAIN (DMARC, or DKIM or SPF for that domain itself). PROMPIT holds an unproven
    question for the operator; otherwise counted and left.
  HTML-only mail is turned into text in one pass over at most 256 KB; headers (256 KB, 1,000 of
  them, 16 KB a value), the From (2,048 characters) and MIME boundaries (200) are bounded the same
  way, so no message holds the courier. Encoded headers and charsets are decoded; attachments are
  named and dropped. A message larger than 5 MB is not read.
- **Time limits** (v12.50 hardening): 10 s to connect, 30 s without an answer, 2 minutes for a
  mailbox session (1 minute for sending; the hand-written routes the same). Past half a session no
  new message is started, so a big batch is read over several passes, never re-read from its start.
- **A refused sign-in** (IMAP's NO to LOGIN, SMTP's 5xx to AUTH) stops reading and sending for 30
  minutes, or until `email_password` changes, held in memory only; the phone hears once, mail
  waiting to go stays where it is, and the status says when it tries again. Gmail's
  `[UNAVAILABLE]` is not a refusal.
- **Sending** (every pass, over `smtp.gmail.com:465`): PROMPIT's support answers from
  `email-out\approved\` as replies in the asker's thread (an automatic one carries
  `Auto-Submitted: auto-replied` and goes once per message, within its daily cap, 20 by default,
  and ONLY to an asker Gmail proved: any other gets only the operator's own answer); and each
  Prop's approved `email` requests from its `outbox\approved\` (or, under the operator's rule,
  straight from `outbox\`, within the daily cap, never with a link), ONLY to the operator's own
  addresses, from `"PROMPIT @address"`. A request with no `to` goes to the author of the email
  it answers (`in_reply_to`), else to the operator's first address. Each is filed in `sent\` or
  `failed\` with a receipt; a passing failure (no connection, a 4xx) is tried again up to five
  times.
- **Beside the hand-written settings.** Nothing reads `courier.json`'s `imap` account since
  v12.69, so the connector reads its mailbox even when `imap.user` is the same address (before,
  it stood back, since two readers would each take the other's mail). A Prop whose outbox a
  hand-written route serves is left to that route. The report names the routes' projects, and
  the routes whose inbox is no longer read (`inboxRetired`), never their addresses.
- **The permission line** gains `imap.gmail.com:993`, `smtp.gmail.com:465` and each Email Prop's
  `outbox` while Email is on. Its messages come into this folder, never into a project.

**Not verified against the real Gmail.** Tested against a stand-in IMAP server on loopback and a
stand-in mailbox and SMTP (`email_test.ts`). Your first real message is the real test.

## Images (v12.53)

One switch per connector in `connectors.json` (`images: true`, written by PROMPIT's DEPLOY;
absent is off, and off is exactly the courier as it was). The code is `images.ts`.

- **What an image is.** PNG, JPEG, GIF or WebP by the file's first bytes, never its name;
  4 MB at most; four with one message; 40 a day per connector.
- **In, only from people who may already instruct a Prop.** Discord: a Prop channel or a hall,
  from someone under Who may write; never a support channel. Telegram: a photo, or a file its
  sender marked an image, from someone on the bot's list; a photo with a caption is a message.
  Email: the image parts of the operator's own authenticated mail; never a support question's.
  Each is written beside the message as `<message id>-<n>.<ext>`, before the message's own
  file. One that is not taken (too large, not an image, the day's limit) is a line in the
  message's `image_notes`; the message arrives all the same.
- **Discord's one more address.** An attachment is downloaded only from the address Discord's
  own answer gave for it: https, exactly `cdn.discordapp.com`, its `/attachments/` path, no
  port, no redirect followed, the read stopped at 4 MB whatever was declared. PROMPIT puts
  `cdn.discordapp.com:443` on the run line only while Discord is on, images are on and the bot
  reads a channel into a Prop. A courier started before that fetches nothing and reports that
  it needs a restart. Telegram's files come from `api.telegram.org`, mail's from the mail.
- **Out, by approval.** A request that names an image is skipped by every auto-send path
  and refused if it reaches a send unapproved. At the approval PROMPIT writes the very bytes
  the operator was shown to `outbox-images/<sha256>.<ext>` here, and puts the hash in the
  approved request. The courier sends that file, and only if it still hashes to that name and
  is still that type. It never opens a project to find an image, and it never deletes one in
  `outbox-images/` (PROMPIT clears those no waiting request names).
- **Out, by the operator's rule (v12.54; since 8 December 2026 without a second switch).** With
  `images` on, a pending request that names an image may go the way its text already goes (the
  same recipients, the same daily cap, never with a link), but only with a ticket: PROMPIT
  freezes the image as it does at an approval and writes `outbox-images/by-rule/<name>.json`,
  whose name is a hash of the project's name, the request's file name and the SHA-256 of the
  request's bytes. The courier works that name out from the request in its hand and takes the
  image's hash and type from the ticket alone; no ticket, a ticket for other bytes, or the switch
  off here, and the request is left for a person as before. A video goes the same way with
  `videos` on (`outbox-videos/by-rule/`, its ticket's name made from "video" and the same three
  parts), and so does a file or a page with `files` on (`outbox-files/by-rule/`). A hand-written
  mail route still never sends an image, a video or a file. A connectors.json from before still
  holding `images_auto` is read without it.
- **How it goes.** Discord: one upload with the message. Telegram: `sendPhoto` with the text as
  the caption (950 characters at most); a GIF, or a photo Telegram refuses as one, as
  `sendDocument`. Email: one message of two parts, to the operator's own addresses only; a
  hand-written mail route refuses a request that names an image.

## Progress (v12.70)

One switch per connector in `connectors.json` (`progress: true` under `discord` and under
`telegram`, written by PROMPIT's DEPLOY). Absent is off, and off is the courier as it was: no
reaction, no status line, and a status file PROMPIT left is removed unsent.

- **The receipt.** When this courier writes a message into a Prop's inbox (a Prop channel or a
  hall in Discord; a listed person's private chat in Telegram), it reacts to it with 👀:
  `PUT /channels/{c}/messages/{m}/reactions/%F0%9F%91%80/@me` in Discord, `setMessageReaction`
  in Telegram. Never for a support channel, never for email. Discord answers 403 without **Add
  Reactions** (and Read Message History): the status says so, no receipt is tried for an hour,
  and messages still arrive. The IDs of the Discord messages it kept are remembered (the last
  300 per channel), so a status line can answer only a message this courier kept.
- **The status line.** PROMPIT writes `status-out/<discord|telegram>-<message id>.json` here:
  `{kind, via, to, reply_to, phase, step?, mins?, retry_mins?, outcome?, final, at}`, a phase
  from a fixed list and whole numbers, no text. The parser refuses any other field or value;
  the words are this courier's own (`statusWords` in `discord.ts`), after "PROMPIT:". It posts
  the line once, as a reply to that message, then edits only the message it posted: at most
  once every 20 s (the last edit may follow 3 s after the one before), 40 edits a line, 100 new
  lines a day per connector. A final line, a stale one (6 h), or one whose destination is no
  longer a Prop channel, a hall or a listed person is removed. Discord edits go by `PATCH
  /channels/{c}/messages/{id}` with mentions and embeds off; Telegram's by `editMessageText`.
  A rate limit keeps the file for the next pass.
- **Faster pickup** (switch or not). While the bot reads a Discord channel into a Prop and its
  token is usable, passes come every 5 s instead of `poll_seconds`; mail and Email still run at
  `poll_seconds`. The wait between passes is a Telegram long poll (`getUpdates`, `timeout` up to
  10 s, `limit` 1) that never moves the offset: the next pass reads the update as before, and
  meeting the same unread update twice means a plain sleep, never a busy loop.
- **No new address.** All of it goes to the hosts the connector already uses.

## What it is not

Not tamper-proof. The chain makes tampering **detectable**, and Gotify's
message history on another host holds the audit heads a local rewrite cannot
reach. An attacker with your account can stop this script; that is what the
heartbeat's silence alert is for, and it only works if the phone is somewhere
you will notice it.

## Test

    deno test --allow-read --allow-write --allow-net --allow-env

from this folder: every `*_test.ts` here. (v12.70: the line here named six files and no `--allow-env`, and two
Discord tests failed under it, in v12.69 too; this is the command PROMPIT's own gate runs.)

Runs against a fake Gotify, a fake SMTP server, a fake IMAP server and a fake
Discord webhook on loopback, and a stand-in Telegram passed in as a function; nothing real
is needed or touched.
