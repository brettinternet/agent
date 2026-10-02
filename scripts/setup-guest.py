#!/usr/bin/env python3
"""Operator-run setup inside a macOS VM, never a broker capability."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess

LABEL = "local.computer.tart-guest-agent"
TOOLS = {"pi", "claude", "codex", "amp"}


def run(args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def repository(value):
    if not isinstance(value, str) or not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_][A-Za-z0-9_.-]*", value
    ) or value.endswith(".git"):
        raise ValueError("Repositories must be owner/repo identifiers without .git")
    return value


def configuration(path):
    config = json.loads(path.read_text())
    if not isinstance(config, dict) or set(config) != {"dotfiles", "repositories", "ai_tools"}:
        raise ValueError("Config requires dotfiles, repositories, and ai_tools only")
    repository(config["dotfiles"])
    repos, tools = config["repositories"], config["ai_tools"]
    if not isinstance(repos, list) or not isinstance(tools, list):
        raise ValueError("repositories and ai_tools must be lists")
    names = [repository(repo).split("/")[1].lower() for repo in repos]
    if len(names) != len(set(names)):
        raise ValueError("Repositories have duplicate destination names")
    if not tools or any(not isinstance(tool, str) or tool not in TOOLS for tool in tools):
        raise ValueError("Select at least one supported AI tool: pi, claude, codex, amp")
    return config


def guest_only():
    if os.geteuid() == 0 or os.uname().sysname != "Darwin":
        raise RuntimeError("Run as the logged-in guest user, not root")
    model = run(["/usr/sbin/sysctl", "-n", "hw.model"], capture_output=True, text=True).stdout
    if not model.strip().startswith("VirtualMac"):
        raise RuntimeError("Refusing setup outside a macOS VM")


def safe_path(home, relative):
    path = home
    for component in Path(relative).parts:
        if component in ("..", "/"):
            raise ValueError("Unsafe setup destination")
        path /= component
        if path.is_symlink():
            raise RuntimeError("Refusing a symlink in a setup destination")
    return path


def agent_definition(executable):
    return {
        "Label": LABEL,
        "ProgramArguments": [str(executable), "--run-agent"],
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 10,
        "LimitLoadToSessionType": "Aqua",
        "ProcessType": "Interactive",
    }


def install_agent(home, executable):
    destination = safe_path(home, f"Library/LaunchAgents/{LABEL}.plist")
    definition = agent_definition(executable)
    if destination.exists() and plistlib.loads(destination.read_bytes()) != definition:
        raise RuntimeError("Existing LaunchAgent differs; review it before replacing")
    destination.parent.mkdir(parents=True, exist_ok=True)
    if not destination.exists():
        with destination.open("xb") as stream:
            plistlib.dump(definition, stream)
        destination.chmod(0o600)
    domain = f"gui/{os.getuid()}"
    loaded = subprocess.run(
        ["/bin/launchctl", "print", f"{domain}/{LABEL}"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ).returncode == 0
    if not loaded:
        run(["/bin/launchctl", "bootstrap", domain, str(destination)])
    print("Guest helper registered for desktop login. Close any manually started helper.")


def clone(repo, destination):
    if destination.exists():
        origin = run(
            ["git", "-C", str(destination), "remote", "get-url", "origin"],
            capture_output=True, text=True,
        ).stdout.strip()
        allowed = {f"https://github.com/{repo}", f"https://github.com/{repo}.git",
                   f"git@github.com:{repo}.git"}
        if origin not in allowed:
            raise RuntimeError("Existing checkout has a different origin; refusing changes")
        return  # Never pull, reset, or overwrite an existing checkout.
    destination.parent.mkdir(parents=True, exist_ok=True)
    run(["gh", "repo", "clone", repo, str(destination)])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--config", type=Path)
    mode.add_argument("--agent-only", action="store_true")
    args = parser.parse_args()
    config = configuration(args.config) if args.config else None
    guest_only()
    home = Path.home()
    os.environ["PATH"] = ":".join([
        "/opt/homebrew/bin", "/opt/homebrew/sbin", str(home / ".local/share/mise/shims"),
        str(home / ".local/bin"), os.environ.get("PATH", ""),
    ])
    if not shutil.which("brew"):
        raise RuntimeError("Install Homebrew in the guest first; see docs/guest-setup.md")
    run(["brew", "install", "cirruslabs/cli/tart-guest-agent"])
    install_agent(home, Path(shutil.which("tart-guest-agent")))
    if args.agent_only:
        return
    run(["brew", "install", "gh", "mise", "python"])
    run(["gh", "auth", "status"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    # Credentials remain in guest gh storage; never mutate a symlinked .gitconfig.
    os.environ.update({
        "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_COUNT": "3",
        "GIT_CONFIG_KEY_0": "credential.https://github.com.helper", "GIT_CONFIG_VALUE_0": "",
        "GIT_CONFIG_KEY_1": "credential.https://github.com.helper",
        "GIT_CONFIG_VALUE_1": "!gh auth git-credential",
        "GIT_CONFIG_KEY_2": "url.https://github.com/.insteadOf",
        "GIT_CONFIG_VALUE_2": "git@github.com:",
        "DOTFILES_AI_TOOLS": ",".join(config["ai_tools"]),
        "HOMEBREW_BUNDLE_MAS_SKIP": "Xcode",
    })
    dotfiles = safe_path(home, ".dotfiles")
    clone(config["dotfiles"], dotfiles)
    run(["brew", "bundle", "install", "--no-upgrade", "--file=darwin/Brewfile"], cwd=dotfiles)
    run(["make", "mac"], cwd=dotfiles)
    run(["mise", "install", "--yes"], cwd=dotfiles)
    run(["make", "mac"], cwd=dotfiles)  # Activate integrations for newly installed tools.
    run(["make", "ai"], cwd=dotfiles)
    for repo in config["repositories"]:
        clone(repo, safe_path(home, "dev/me/" + repo.split("/")[1]))
    print("Guest setup complete. Xcode, Apple accounts, and host tunnel setup remain manual.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from None
