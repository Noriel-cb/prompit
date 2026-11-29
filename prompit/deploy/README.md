# Deploying PROMPIT for unattended work

This folder is the deployment shape for butlers that run while nobody is
watching — at home or in a company. None of it changes PROMPIT; all of it
changes what a compromised PROMPIT could reach. Every script here is short,
and you should read each one before running it.

## The shape, in one paragraph

PROMPIT runs as **its own standard Windows user**, not as you. Its account
can read and write the install folder and the projects folder, read the
engine and the models, and nothing else: not your documents, not your
browser sessions, not your credential store, not your mail. A **watchdog**
outside PROMPIT restarts or kills it when its liveness file goes stale. The
**courier** (`C:\PROMPIT-courier\`) runs as *you*, holds the Gotify token,
and forwards alerts. A **signed manifest** lets PROMPIT refuse to start when
its own files are not what you released. For a company: put the whole thing
in a **VM** with one shared folder as the only membrane, and run the courier
on the host.

**What runs as you stays out of its reach (v12.69).** The account must write
the install folder to run PROMPIT, and some of the install runs as *you*:
the scripts in this folder (run elevated or with sudo), the courier's source
(DEPLOY copies it into the courier's folder, where it runs as you), and the
sealed operator tools. On Windows `setup-butler-user.ps1` now denies the
account writing them, by an explicit deny that wins over the install grant:
`deploy\`, `courier\` and `.prompit_tools\` whole, and every file the signed
list (`prompit_manifest.json`) names; it also locks the Gotify folder
(`-Gotify`, default `C:\Gotify`) as it locks the courier's. Run it again after
an update. DEPLOY's courier copy refuses, in a signed install, a courier file
that no longer hashes to what was signed, before anything is copied. **On
Linux this cannot hold**: whoever may write a folder may rename any file in
it, so the account can replace files in the install whatever their own
rights. `setup-butler-user.sh` therefore installs a root-owned copy of the
launcher at `/usr/local/bin/prompit-run-as-butler`: start PROMPIT with that,
and never run anything from the install with sudo after setup. The courier
copy's hash check applies on Linux too.

**Not changed, and said:** the account has no access to the courier's folder,
which holds the courier's exchange folders (`hall-in`, `telegram-in`,
`email-in`, `support-in`, and the `-out` folders PROMPIT writes). So with
PROMPIT under this account, Discord halls and support, Telegram and Email
deliver nothing to PROMPIT and its answers are not filed. Opening those
folders to the account would widen what it reaches; that is your decision,
and the scripts do not make it.

## Files

| file | what it does | run as |
|---|---|---|
| `setup-butler-user.ps1` | creates the standard user, grants exactly the folders it needs | Administrator, once |
| `run-as-butler.bat` | starts PROMPIT under that user (Windows asks for its password) | you |
| `watchdog.ps1` | kills a hung PROMPIT, optionally restarts a dead one; logs to `.prompit_loop\watchdog.log` | scheduled task |
| `register-watchdog.ps1` | registers `watchdog.ps1` with Task Scheduler every 5 minutes | Administrator, once |

### On Linux (v12.12)

| file | what it does | run as |
|---|---|---|
| `setup-butler-user.sh` | creates the standard user with no password (nobody can log in as it), grants exactly the folders it needs with ACLs, locks the courier folder and the signing key away from it | you, with `sudo`, once. PROMPIT's DEPLOY panel shows you the command and never runs sudo itself |
| `run-as-butler.sh` | starts PROMPIT under that user (`sudo -u`, so sudo asks for YOUR password). Since v12.69 the setup installs a root-owned copy as `/usr/local/bin/prompit-run-as-butler`: use that one, not the copy in the install, which the user can replace | you |
| `watchdog.sh` | the same as `watchdog.ps1`: ends a hung PROMPIT, optionally restarts a dead one; logs to `.prompit_loop/watchdog.log` | a systemd user timer, which DEPLOY registers under your own account; no admin |

The courier's launcher is `courier/courier.sh`, and "start at login" makes Gotify and the
courier systemd user services (they start at login, as Windows' logon tasks do; to run them
before you log in, `loginctl enable-linger` is yours to decide). Your home folder is usually
`750`, so the butler user can only reach an install under it through pass-through entries the
setup prints one by one; an install under `/opt` and projects under `/srv` avoid that. The
butler user also needs a `deno` it can run: the setup says how if it has none.

## Order

1. **Sign the release.** In the install folder:
   `deno run --allow-read --allow-write prompit_sign.ts keygen` (once; keep
   the fingerprint it prints somewhere that is not this machine), then
   `deno run --allow-read --allow-write prompit_sign.ts sign`. Move
   `prompit_signing.key` OFF the machine or into a folder the butler user
   cannot read. PROMPIT now prints the key fingerprint at every start and
   refuses to start if a file changed.
2. **Create the user.** `setup-butler-user.ps1 -Install C:\path\to\prompit -Projects D:\butler-projects` from an elevated PowerShell. It prompts for the new user's password; PROMPIT never sees it.
3. **Start under it.** `run-as-butler.bat`. The browser tab you open is still yours; the *process* is not.
4. **Register the watchdog.** `register-watchdog.ps1 -Install C:\path\to\prompit`.
5. **Run the courier** as yourself (its README).

## What each piece is honestly for

- **The dedicated user** limits blast radius. It does nothing against the
  model (the sandbox does that); it is for the day a bug in PROMPIT's own
  process, or in the engine, is driven by something hostile. The damage is
  then a standard user's, not yours.
- **The watchdog** is independent of the thing it watches — the principle
  behind the whole layer. It reads one file's timestamp and one pid; it
  cannot be talked to.
- **The manifest** is a gate, not a wall: a tamperer who edits the check
  wins. The fingerprint you kept is the piece that survives that.
- **The VM** is the second wall of a different kind for a company: a Deno
  bug and a hypervisor bug are unrelated, which is the point of having two.

## Why not Docker

Asked often enough to answer here. On Windows, Docker Desktop runs *Linux*
containers inside a WSL2 virtual machine, so putting PROMPIT in one means
running it on Linux — where the Job Object (wall two) and the Low-integrity
token (wall three) do not exist, the terminal does not exist, and PROMPIT has
never been run at all. You would trade two kernel-enforced walls, proven on
this platform, for one container boundary on an untested one. It is a net
loss.

The same goes for the parts around it. `llama-server` needs the GPU and runs
with your rights either way. The courier must read `.prompit_loop` on the
host, and its permission line is already narrower than a default container's.
Gotify is a single 15 MB executable; a 2 GB VM to host it is not a security
measure.

If you want a boundary at the machine level, use a **virtual machine or a
second PC**, not a container. Note the catch before you plan around it: the
GPU stays with the host, so butlers inside a VM cannot reach the local engine
without relaxing PROMPIT's loopback-only rule — which is a security boundary,
not a convenience. That option is for a second machine with its own GPU.

## Not verified here

These scripts were written against Windows 11 and PowerShell 5.1 and read for
correctness; creating a local user and a scheduled task needs an
Administrator session that the development environment does not have, so
**they have not been executed**. Read them, run them once by hand, and check
`whoami` in the PROMPIT console and the watchdog log before trusting either.

On Linux (Ubuntu 26.04, v12.12) `watchdog.sh` and the systemd services were
run and measured; `setup-butler-user.sh` needs sudo, so it has only been
checked to refuse without it. The same advice holds: read it, run it once,
and check that `prompit-run-as-butler` prints `prompit-butler` before trusting it.

The v12.69 additions to both setup scripts (the denies, the Gotify lock, the
root-owned launcher copy) were not run either: they need an elevated prompt
or sudo and a second account. The PowerShell script parses, its manifest
expression was run against a scratch manifest, and the shell script passes
`sh -n`.
