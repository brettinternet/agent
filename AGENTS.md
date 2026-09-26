# Computer: agent instructions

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
