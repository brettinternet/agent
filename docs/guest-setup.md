# Repeatable guest setup

Run `scripts/setup-guest.py` **inside the macOS VM**, as its logged-in desktop
user. It refuses root and non-VM Macs. It is an operator provisioning command,
not an API exposed by the host broker. The configured dotfiles repository is
trusted executable code: its installers can modify anything the guest user can.

New `task vm:create` VMs have a 200 GB disk from the start, avoiding recovery
partition surgery later. `task vm:start` enables clipboard sharing while
disabling audio and USB accessory passthrough; it does not share host
directories.

## One-time prerequisites

1. Complete macOS Setup Assistant with a separate guest account. Do not migrate
   host credentials or sign into the host's Apple Account.
2. Install Xcode Command Line Tools (`xcode-select --install`) and
   [Homebrew](https://brew.sh/) inside the guest. These can require local GUI or
   administrator interaction; never send passwords to an agent or put them in
   command arguments.
3. Install the guest helper and GitHub CLI:

   ```sh
   /opt/homebrew/bin/brew install gh cirruslabs/cli/tart-guest-agent
   /opt/homebrew/bin/tart-guest-agent --run-agent
   ```

   Keep that Terminal open until the LaunchAgent below is installed. The helper
   enables host-to-guest `tart exec` and bidirectional clipboard sharing,
   without giving the guest a host shell. Test clipboard sharing with harmless
   text. Replace copied credentials with harmless text after use;
   clipboard-history applications can retain older values independently.

4. Authenticate `gh` in a second guest Terminal, using credentials limited to
   the intended repositories. Do not copy host credentials. Choose **No** when
   asked to authenticate Git if `~/.gitconfig` is managed by dotfiles: the setup
   script supplies a process-local credential helper without editing that file.
   During setup only, GitHub SSH-style URLs are redirected to HTTPS so dotfile
   integrations can use that same guest credential instead of requiring an SSH
   key.
5. Obtain this checkout in the guest, or transfer its public setup script. Keep
   private configuration outside Git. Existing guest checkouts are preserved,
   never reset or automatically pulled.

## Configuration and execution

Create an owner-only `~/.config/computer/guest-setup.json` in the guest,
replacing the example owner/repository names:

```json
{
  "dotfiles": "your-user/dotfiles",
  "repositories": ["your-user/project"],
  "ai_tools": ["pi"]
}
```

The dotfiles repository must provide `make mac`, `make ai`, and
`darwin/Brewfile`. Repositories are cloned to `~/dev/me/<repository-name>`;
colliding names, unsafe identifiers, and symlink destinations are rejected.
Supported AI selections are `pi`, `claude`, `codex`, and `amp`. Selection is
explicit because some dotfiles installations otherwise enable no AI tools.

From the guest checkout, run in a desktop Terminal:

```sh
python3 scripts/setup-guest.py --config ~/.config/computer/guest-setup.json
```

This installs the helper, registers its user LaunchAgent, installs bootstrap CLI
dependencies, checks GitHub authentication, installs the dotfiles Brewfile, runs
`make mac`, installs Mise tools, reruns `make mac` to enable newly available
integrations, runs `make ai` with the selected tools, and clones the repository
list. Xcode is deliberately deferred; install it through the guest App Store
once the assistant Apple Account is ready. Packages such as GPG Suite can ask
for a guest administrator password. Run locally for those prompts, not through
noninteractive RPC. Errors stop setup; resolve the cause and rerun. Existing
repositories are checked for the expected origin and left unchanged, including
local edits. Installers may still execute again on a rerun.

Never run `make ai` later with an unintended empty selection: pass the same
`DOTFILES_AI_TOOLS` selection or rerun this setup command.

## Always-on guest helper

To install only the helper and its service:

```sh
python3 scripts/setup-guest.py --agent-only
```

The service is `local.computer.tart-guest-agent`, stored under the guest user's
`~/Library/LaunchAgents/`. It runs `tart-guest-agent --run-agent` automatically
at graphical login and restarts after a crash. Close the manually started helper
after registration to avoid two processes competing for its channel. An existing
differing plist is not overwritten. No helper output or clipboard content is
logged by this setup.

This is intentionally a **LaunchAgent, not a root LaunchDaemon**. Clipboard
sharing needs the user's desktop session, and RPC commands should not run as
root. FileVault unlock and the first graphical login after reboot remain manual;
this does not enable automatic login or weaken disk encryption. The helper runs
even after closing its old Terminal window once the service has taken over.

Verify from the host:

```sh
mise exec tart -- tart exec computer /usr/bin/id -un
```

The result must be the guest user, not root. Test clipboard sharing manually in
both directions with harmless text. To disable the service inside the guest:

```sh
launchctl bootout gui/$(id -u)/local.computer.tart-guest-agent
```

Move its plist out of `~/Library/LaunchAgents/` if it should also stay disabled
at subsequent logins. Stop/start the VM with `tart run --no-clipboard computer`
when clipboard sharing is not wanted.

## Clipboard recovery

Once the LaunchAgent is installed, **do not start a second helper manually**.
The service already runs `--run-agent`; competing copies are unnecessary. A
working `tart exec` channel alone does not prove clipboard sharing is healthy.

If clipboard sharing stops, first verify that the active VM was not started with
`--no-clipboard`. Close any manually started helper Terminal process, leaving
the LaunchAgent in charge. Then run this **inside a guest Terminal**:

```sh
launchctl kickstart -k "gui/$(id -u)/local.computer.tart-guest-agent"
```

This restarts only the guest helper, not the VM or other apps. Test both
directions with harmless disposable text and the VM window focused; never
inspect or test with credentials. Do not repeatedly start new helpers as a
workaround.

Observed recovery on Tart 2.38.0 / guest macOS 27.0.1: two helper processes were
present; stopping the manual copy alone did not restore sharing. Restarting the
managed LaunchAgent restored both directions, confirmed by the operator. The
underlying cause of the stalled clipboard connection is not yet proven; no
automatic restart loop or speculative upstream fix has been added.

## Still separate

This script provisions the guest and interactive tools, not the planned Pi
Durable assistant. Selecting `pi` or installing personal Pi extensions
(including pi-vcc) does not configure Durable, its compaction, or iMessage.
Continue with [the authoritative implementation plan](next-steps.md); do not
install Push by default.

Apple Account enrollment, Pi/model authentication, macOS privacy permissions,
and the restricted **guest-to-host** SSH tunnel remain explicit setup steps.
Neither this command nor the guest helper configures the host tunnel, grants
host Full Disk Access, copies broker tokens, pushes commits, or sends messages.
