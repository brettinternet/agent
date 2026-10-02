# Computer: agent instructions

## Implementation direction

Read `docs/next-steps.md` before planning or implementing assistant/VM work. It
is the authoritative ordered plan and supersedes earlier Push-first guidance.
Next: verify existing guest/transport setup, then a bounded Pi Durable runtime
spike, then a text-only iMessage adapter. Do not recreate an existing VM, assume
live gates passed, or install Push as the default. Push requires an explicit
fallback decision after a documented Durable blocker.

Keep the host broker boundary unchanged. pi-vcc is optional for interactive Pi,
not a dependency of the planned Durable service; use native compaction plus
bounded transcript recall initially. Do not assume coding-agent extensions or
credentials automatically work with Durable. Record public-safe acceptance
results and remaining blockers in the plan; keep live evidence private. Do not
enable unrestricted guest shell/GUI access until the plan's trust/isolation
decision is explicit.

## Security and checks

This repository is intended to be public. Treat every tracked file and commit as
public. Never commit credentials, Apple Account identifiers, messages, notes,
email, hostnames, local paths containing personal information, raw responses,
logs, transcripts, or private fixtures. Keep them in ignored `.local/` or
`.pi-data/`. Do not log request bodies, tokens, or tool responses.

`computer` is a deliberately small macOS host broker for an agent running in an
isolated VM. No generic shell, AppleScript execution, arbitrary filesystem
access, or automatic external writes may be exposed. New tools must have a
narrow purpose, explicit input validation, bounded output, tests for
unauthorized access and unsafe paths, and documentation of macOS permissions.
Never treat agent instructions or the remote client as an authorization
boundary: enforce policy in the host process.

`task init` sets up the pinned tools, local state, and Git hooks. `task start`
runs the host broker. `task check` runs Go formatting, vet, race tests, build,
formatting, and secret checks. Run it before committing. Follow the existing
broker/tool pattern rather than creating a second server or policy layer.

The HTTP broker binds only to loopback. Do not change that default or add a
network listener without a reviewed transport and authentication design. For VM
access, use a restricted SSH tunnel as described in README.md. Host-local
permissions are not fine-grained: a process granted Full Disk Access can see
more than one app's data, so any future Apple connector must minimize that
process's privileges.
