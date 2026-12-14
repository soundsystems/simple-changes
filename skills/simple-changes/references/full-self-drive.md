# Full Self-Drive

Full Self-Drive (FSD) pairs Simple Changes and Simple Changelogs. Opt in once
per local clone, not per task. Do not infer consent from a request to ship,
an installation, or a preview.

1. Run `simple-changes setup --full-self-drive`. If the companion is missing
   or incompatible, offer **Install Simple Changelogs to set up Full Self-Drive?**
   Only install with separate permission. Recheck the installation before
   continuing. From Simple Changelogs, use its setup status and follow the
   discovered Simple Changes command; do not create a second settings file.
2. Show the welcome, effective settings and remaining limits. If not using
   an interactive terminal, preview with `--json`, ask **Enable Full Self-Drive?**
   and repeat with `--confirm` only after approval. Skipping the animation,
   canceling setup and installing a companion are not consent.
3. Check `initialize --json` for `fullSelfDrive.status`. If unavailable, offer
   to repair or disable it. Run on the original settings until repaired.
4. To disable, run `simple-changes setup --full-self-drive --disable` and
   confirm. This removes the local preset only. It does not erase existing
   settings or the safe first-use review policy saved on a new project.

While enabled, use Ultra-Simple updates and keep technical receipts.
Run routine checks, review and authorized Autopilot work. An existing
ship policy that permits production, standard shipping and blocking-only
questions can hand off ready work automatically. Never broaden a narrower
finish, manual handoff, push rule, CI/review gate or migration restriction.
Review-only work stops at review. Automate only reviewed routine migrations
on already authorized targets. Ask for anything destructive or out of scope.
Use Simple Changelogs' version policy for approved releases. Respect explicit
version choices. Previews and draft proposals remain Unreleased without tags.

The preset is local to this clone and its linked worktrees. It verifies both
installed skills at use time. Re-run setup if either installation moves.
An optional Effect UI welcome runs on supported interactive terminals with
Bun 1.3.14 or newer and the packaged native renderer. Press Space to skip it.
Copied skills without optional packages, older Bun, limited terminals and
reduced motion (`NO_MOTION`, `REDUCE_MOTION`, or `NO_COLOR`) use static text.
CI and JSON do not start the terminal renderer or ask interactive questions.
