#!/usr/bin/env python3
"""Operator-only Tart LaunchAgent management; never exposed by the host broker."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess

LABEL = "local.computer.tart-vm"


def run(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, **kwargs)


def host_only():
    if os.geteuid() == 0 or os.uname().sysname != "Darwin":
        raise RuntimeError("Run as the logged-in macOS host user, not root")
    if run(["/usr/sbin/sysctl", "-n", "hw.model"]).stdout.strip().startswith("VirtualMac"):
        raise RuntimeError("Run on the host, not inside the guest")
    run(["/bin/launchctl", "print", f"gui/{os.getuid()}"])


def safe_path(home, relative):
    # Same destination policy as setup-guest.py: do not follow existing symlinks.
    path = home
    for part in Path(relative).parts:
        if part in ("..", "/"):
            raise ValueError("Unsafe service destination")
        path /= part
        if path.is_symlink():
            raise RuntimeError("Refusing a symlink in a service destination")
    return path


def definition(home, executable, vm="computer", graphics=False, clipboard=False):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", vm):
        raise ValueError("Use a local VM name: letters, digits, dots, underscores, hyphens")
    if not Path(executable).is_absolute():
        raise ValueError("Tart executable must be absolute")
    args = [str(executable), "run", "--no-audio", "--no-usb-accessories"]
    if not graphics:
        args.append("--no-graphics")
    if not clipboard:
        args.append("--no-clipboard")
    return {
        "Label": LABEL,
        "ProgramArguments": args + [vm],
        "EnvironmentVariables": {"HOME": str(home), "TART_HOME": str(home / ".tart")},
        "RunAtLoad": True,
        "KeepAlive": {"SuccessfulExit": False},
        "ThrottleInterval": 30,
        "LimitLoadToSessionType": "Aqua",
        "ProcessType": "Interactive",
        # Do not persist raw Tart output, paths, or guest data.
        "StandardOutPath": "/dev/null",
        "StandardErrorPath": "/dev/null",
    }


class Service:
    def __init__(self, home):
        self.home = home
        self.manual = safe_path(home, f"Library/Application Support/computer/{LABEL}.plist")
        self.login = safe_path(home, f"Library/LaunchAgents/{LABEL}.plist")
        self.domain = f"gui/{os.getuid()}"
        self.target = f"{self.domain}/{LABEL}"

    def installed(self):
        paths = [p for p in (self.manual, self.login) if p.exists()]
        if len(paths) > 1:
            raise RuntimeError("Conflicting service plists; review both before continuing")
        if not paths:
            return self.manual, None
        path = paths[0]
        value = plistlib.loads(path.read_bytes())
        if not isinstance(value, dict):
            raise RuntimeError("Unrecognized service plist; refusing changes")
        args = value.get("ProgramArguments", [])
        if not isinstance(args, list) or not all(isinstance(arg, str) for arg in args):
            raise RuntimeError("Unrecognized service plist; refusing changes")
        try:
            expected = definition(self.home, args[0], args[-1],
                                  "--no-graphics" not in args, "--no-clipboard" not in args)
        except (IndexError, TypeError, ValueError):
            raise RuntimeError("Unrecognized service plist; refusing changes") from None
        if value != expected:
            raise RuntimeError("Unrecognized service plist; refusing changes")
        return path, value

    def loaded(self):
        result = subprocess.run(["/bin/launchctl", "print", self.target],
                                capture_output=True, text=True)
        if result.returncode == 0:
            return result.stdout
        # A missing job is distinct from a permission/domain failure.
        if result.returncode == 113:
            return None
        raise RuntimeError("Cannot inspect launchd service; check the desktop login session")

    def verify_loaded(self, loaded, value):
        # launchctl has no JSON output. Fail closed if its display format changes.
        program = re.search(r"^\tprogram = (.+)$", loaded, re.MULTILINE)
        arguments = re.search(r"^\targuments = \{\n(.*?)^\t\}", loaded,
                              re.MULTILINE | re.DOTALL)
        environment = re.search(r"^\tenvironment = \{\n(.*?)^\t\}", loaded,
                                re.MULTILINE | re.DOTALL)
        actual_args = [line.strip() for line in arguments[1].splitlines()] if arguments else []
        actual_env = dict(line.strip().split(" => ", 1)
                          for line in environment[1].splitlines() if " => " in line) if environment else {}
        if (not program or program[1] != value["ProgramArguments"][0]
                or actual_args != value["ProgramArguments"]
                or any(actual_env.get(key) != expected
                       for key, expected in value["EnvironmentVariables"].items())):
            raise RuntimeError("Loaded job differs from saved configuration; refusing lifecycle changes")

    def vm_state(self, value):
        args = value["ProgramArguments"]
        env = dict(os.environ, **value["EnvironmentVariables"])
        rows = json.loads(run([args[0], "list", "--format", "json"], env=env).stdout)
        matches = [row for row in rows if row.get("Name") == args[-1]
                   and row.get("Source") == "local"]
        if len(matches) != 1:
            raise RuntimeError("Configured local VM is missing; no VM will be created")
        state = matches[0]["State"].lower()
        if state not in ("running", "stopped", "suspended"):
            raise RuntimeError("Unrecognized Tart VM state")
        return state

    def configure(self, executable, vm, graphics, clipboard):
        path, current = self.installed()
        value = definition(self.home, executable, vm, graphics, clipboard)
        if current == value:
            return
        if self.loaded() is not None:
            raise RuntimeError("Stop the service before changing its configuration")
        self.vm_state(value)
        path.parent.mkdir(parents=True, exist_ok=True)
        # Atomic replacement; a failed write leaves the prior configuration intact.
        temporary = safe_path(self.home, str(path.relative_to(self.home)) + ".new")
        with temporary.open("xb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            plistlib.dump(value, stream)
        temporary.replace(path)

    def action(self, action):
        path, value = self.installed()
        if value is None:
            if action == "status":
                print("Service not configured; login startup disabled")
                return
            raise RuntimeError("Configure the service first: task vm:service -- configure")
        if action in ("enable", "disable"):
            destination = self.login if action == "enable" else self.manual
            if path != destination:
                destination.parent.mkdir(parents=True, exist_ok=True)
                path.rename(destination)
            print("Login startup " + ("enabled" if action == "enable" else "disabled")
                  + "; current process unchanged")
            return
        loaded = self.loaded()
        if loaded is not None and action in ("start", "stop"):
            self.verify_loaded(loaded, value)
        if action == "start":
            running_job = loaded is not None and re.search(r"^\tpid = [0-9]+$", loaded, re.MULTILINE)
            if not running_job and self.vm_state(value) == "running":
                raise RuntimeError("VM already running outside this service; shut it down first")
            if loaded is None:
                run(["/bin/launchctl", "bootstrap", self.domain, str(path)])
            else:
                # No -k: never terminate an already-running managed VM.
                run(["/bin/launchctl", "kickstart", self.target])
            print("Start requested; use status to check process and VM state")
        elif action == "stop":
            if loaded is not None:
                run(["/bin/launchctl", "bootout", self.target])
            print("Service unloaded; login startup setting unchanged")
        elif action == "status":
            print("Login startup: " + ("enabled" if path == self.login else "disabled"))
            print("Service: " + ("loaded" if loaded is not None else "unloaded"))
            if loaded:
                for line in loaded.splitlines():
                    if re.fullmatch(r"\s*(state = [a-z ]+|pid = [0-9]+|last exit code = -?[0-9]+)\s*", line):
                        print(line.strip())
            print("VM: " + self.vm_state(value))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    configure = commands.add_parser("configure", help="Save settings without starting the VM")
    configure.add_argument("--vm", default="computer")
    configure.add_argument("--graphics", action="store_true", help="Show Tart's VM window")
    configure.add_argument("--clipboard", action="store_true", help="Enable bidirectional clipboard")
    for name, help_text in {
        "start": "Start now without changing login startup",
        "stop": "Unload and power off the VM (save guest work first)",
        "status": "Show metadata only",
        "enable": "Start at future host desktop logins; do not start now",
        "disable": "Disable future login startup; do not stop now",
    }.items():
        commands.add_parser(name, help=help_text)
    args = parser.parse_args()
    host_only()
    service = Service(Path.home())
    if args.action == "configure":
        executable = Path(run(["mise", "which", "tart"]).stdout.strip()).resolve(strict=True)
        if not executable.is_file() or not os.access(executable, os.X_OK):
            raise RuntimeError("Configured Tart executable is not executable")
        service.configure(executable, args.vm, args.graphics, args.clipboard)
        print("Configuration saved; process and login startup setting unchanged")
    else:
        service.action(args.action)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError:
        raise SystemExit("Command failed; inspect local service status (raw output withheld)") from None
    except (ValueError, RuntimeError, OSError, plistlib.InvalidFileException) as error:
        raise SystemExit(str(error)) from None
