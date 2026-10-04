# Managed host VM service

The optional host LaunchAgent supervises **Tart**, not the broker, guest helper,
SSH tunnel, or Durable application. It never creates a VM or changes the broker
boundary. Run these commands as the logged-in host user, without `sudo`.

## Configure and start

```sh
task vm:service -- configure
task vm:service -- start
task vm:service -- status
```

`configure` selects the existing local `computer` VM and resolves the
repository's mise-selected Tart executable to an absolute path. No shell, mise,
checkout, or Python is needed by the running service. Reconfigure after
upgrading/removing that Tart installation. The VM store is explicitly `~/.tart`;
custom `TART_HOME` stores are not supported. One managed VM per host user is
supported.

Defaults: headless, clipboard disabled, no audio/USB accessory passthrough,
normal Tart NAT, no shared folders, no VNC listener. Optional configuration:

```sh
task vm:service -- configure --vm computer --graphics --clipboard
```

Omit `--graphics` or `--clipboard` to disable that feature. Each `configure`
invocation supplies the full configuration; omitted options revert to defaults.
Changing settings requires stopping the loaded service first. Configuration
alone never stops/starts a VM and preserves the existing login-startup setting.
Bidirectional clipboard sharing requires the guest helper and weakens isolation.
Closing the graphics window stops Tart; it is not a detach operation. Minimize
it instead. Headless mode cannot acquire a Tart window later without restarting;
use the foreground method for setup or FileVault recovery. No remote desktop or
SSH access is enabled automatically.

`start` detaches through launchd, so closing Terminal does not stop the VM. It
refuses to adopt an already-running foreground VM. Shut down that VM first;
there is no live foreground-to-launchd handoff. Tart's own VM lock also prevents
two processes from running the same image. A successful start request is not a
guest readiness check; inspect `status` afterward.

## Optional startup at host login

```sh
task vm:service -- enable   # future desktop logins; does not start now
task vm:service -- disable  # removes login startup; does not stop now
```

Startup is **off by default**. This is host desktop login, not system boot
before login. No root LaunchDaemon is installed. Host FileVault unlock/login and
an unlocked keychain may be required; guest FileVault unlock and guest desktop
login remain separate manual steps. Locking the host screen is not logout, but
does not guarantee guest/keychain-dependent features work. Logout ends this user
service; host sleep pauses useful VM work. Restart/login and locked-session
behavior with the real VM still require operator verification.

The single private plist is stored at one of these locations:

- Manual startup:
  `~/Library/Application Support/computer/local.computer.tart-vm.plist`
- Login startup: `~/Library/LaunchAgents/local.computer.tart-vm.plist`

Enable/disable moves that file without changing the loaded job. Symlinked,
conflicting, or unrecognized definitions are refused rather than overwritten. Do
not manage the same label with separate `launchctl enable/disable` overrides or
macOS background-item controls; such external restrictions may prevent startup.

## Restart and stop behavior

launchd restarts Tart after an unsuccessful exit, with a 30-second throttle. A
successful Tart exit (including normal guest shutdown) stays stopped until
`start` or the next enabled host login. Repeated failures remain throttled;
there is no guest readiness watchdog or guarantee of crash recovery inside it.

```sh
task vm:service -- stop
```

**Save guest work first.** Stop unloads the job and terminates Tart; it is a VM
power-off, not a graceful guest OS shutdown or suspend. For a clean shutdown,
shut down from inside the guest, wait for `status` to report stopped, then
unload with `stop`. There is no claim of protection against data loss on
termination, host logout, or power failure. `stop` never targets an unmanaged
foreground VM and does not disable the next enabled login start. To leave it
off, use both `disable` and `stop`.

To return to the existing foreground method:

```sh
task vm:service -- disable
task vm:service -- stop
task vm:start
```

The foreground task is unchanged (window and clipboard enabled). To remove the
configuration, first disable and stop, then move the manual-startup plist to
Trash in Finder. No VM image is removed.

## Diagnostics and acceptance

`status` reports login startup, launchd state/PID/last exit code when available,
and Tart VM state. Loaded is not necessarily running; running is not
guest-ready. Raw Tart stdout/stderr are discarded to avoid accumulating private
output. If startup fails, stop the service and use `task vm:start` interactively
to diagnose keychain/guest setup, or run the configured Tart flags from a
private terminal. Do not publish raw output, generated plists, or local paths.

Synthetic tests: `python3 -m unittest discover -s scripts -p 'test_*.py'`. The
tests cover safe defaults, input/path guards, configuration, startup toggles,
process ownership checks, failure handling, and redacted status. An opt-in macOS
integration test uses a uniquely labeled launchd job with a synthetic process in
temporary storage, never a VM:

```sh
VM_SERVICE_LAUNCHD_TEST=1 python3 -m unittest discover -s scripts -p 'test_vm_service.py'
```

This verifies actual launchd start, crash restart, successful exit, and unload.
Real-VM start/stop, crash restart, login startup, and locked-session gates are
separate; do not infer those passed from synthetic tests. No service is enabled
by `task init`.
