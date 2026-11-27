#!/usr/bin/env python3
"""Record verified company SCRM releases and retire superseded archives."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tarfile
import tempfile
import urllib.request


ROOT = Path("/data/image-opt-20261112")
LEGACY = "02fa6f2a865b-2f01eb35b3cc"
SERVICES = (
    ("scrm-ai-platform-test", 0, "12082/ready"),
    ("scrm-ai-platform-studio", 1, "12083/api/agents"),
    ("scrm-workbench-history", 1, "12119/health"),
    ("scrm-workbench-talk-match", 1, "12118/apps/2-1"),
    ("scrm-workbench-talk-match-tongchongpet", 1, "12121/apps/2-1"),
)


def tags(revision):
    if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{12}(?:-[0-9a-f]{12})?", revision):
        raise ValueError(f"Invalid SCRM release ID: {revision}")
    platform, _, studio = revision.partition("-")
    return f"local/scrm-ai-platform:{platform}", f"local/scrm-ai-platform-studio:{studio or platform}"


def package_paths(root, revision):
    tags(revision)
    if revision == LEGACY:
        directory = root / "rollback"
        return directory / "scrm-02fa6f2a-2f01eb35.image.tar.gz", directory / "scrm-02fa6f2a-2f01eb35.SHA256SUMS"
    directory = root / "releases" / f"scrm-{revision}"
    return directory / "image.tar.gz", directory / "SHA256SUMS"


def owned(path, kind):
    metadata = path.lstat()
    if not kind(metadata.st_mode) or metadata.st_uid != os.geteuid() or metadata.st_mode & 0o022:
        raise ValueError(f"Unsafe archive path: {path}")


def package_files(root, revision):
    archive, checksum = package_paths(root, revision)
    owned(archive.parent.parent, stat.S_ISDIR)
    owned(archive.parent, stat.S_ISDIR)
    if revision != LEGACY and set(archive.parent.iterdir()) - {archive, checksum}:
        raise ValueError(f"Unexpected files in {archive.parent}")
    return archive, checksum


def verify_package(root, revision):
    archive, checksum = package_files(root, revision)
    for path in (archive, checksum):
        owned(path, stat.S_ISREG)
    match = re.fullmatch(r"([0-9a-f]{64}) [ *]" + re.escape(archive.name), checksum.read_text().strip())
    if not match:
        raise ValueError(f"Invalid checksum file: {checksum}")
    digest = hashlib.sha256()
    with archive.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != match[1]:
        raise ValueError(f"Checksum mismatch: {archive}")
    with tarfile.open(archive, "r|gz") as package:
        for member in package:
            if member.name in ("manifest.json", "./manifest.json") and member.isfile() and member.size <= 1024 * 1024:
                manifest = json.load(package.extractfile(member))
                present = {tag for image in manifest for tag in image.get("RepoTags") or []}
                if set(tags(revision)) <= present:
                    return
                break
    raise ValueError(f"Archive lacks the expected SCRM image tags: {archive}")


def check_live(revision):
    expected = tags(revision)
    actual = subprocess.check_output(
        ["docker", "inspect", "--format", "{{.State.Running}} {{.Config.Image}}", *(name for name, _, _ in SERVICES)],
        text=True, timeout=15,
    ).splitlines()
    if actual != [f"true {expected[role]}" for _, role, _ in SERVICES]:
        raise ValueError("The running SCRM containers do not match the verified release")
    for _, _, path in SERVICES:
        with urllib.request.urlopen(f"http://127.0.0.1:{path}", timeout=5) as response:
            if response.status != 200:
                raise ValueError(f"SCRM health check failed: {path}")


def save_state(path, state):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temporary:
        json.dump(state, temporary)
        temporary.write("\n")
        temporary.flush()
        os.fsync(temporary.fileno())
    os.replace(temporary.name, path)
    descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def load_state(path):
    owned(path, stat.S_ISREG)
    state = json.loads(path.read_text())
    revisions = [state["current"], state["previous"], *state["pending"]]
    for revision in revisions:
        tags(revision)
    if len(set(revisions)) != len(revisions):
        raise ValueError("Duplicate IDs in the release state")
    return state


def remove_package(root, revision):
    archive, _ = package_paths(root, revision)
    if not archive.parent.exists() and not archive.parent.is_symlink():
        return
    archive, checksum = package_files(root, revision)
    for path in (archive, checksum):
        if path.exists() or path.is_symlink():
            owned(path, stat.S_ISREG)
    archive.unlink(missing_ok=True)
    checksum.unlink(missing_ok=True)
    if revision != LEGACY:
        archive.parent.rmdir()


def run(root, action, revision=None, previous=None):
    owned(root, stat.S_ISDIR)
    state_path = root / "scrm-archive-state.json"
    with (root / "scrm-archive-state.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if action == "initialize":
            if state_path.exists() or state_path.is_symlink() or revision == previous:
                raise ValueError("Release state already exists or initial releases are identical")
            check_live(revision)
            verify_package(root, revision)
            verify_package(root, previous)
            state = {"current": revision, "previous": previous, "pending": []}
            save_state(state_path, state)
        else:
            state = load_state(state_path)
        if action != "finalize":
            return state

        check_live(revision)
        current = state["current"]
        retained_previous = state["previous"] if revision == current else current
        verify_package(root, revision)
        verify_package(root, retained_previous)
        check_live(revision)
        pending = {*state["pending"], state["previous"]} - {revision, retained_previous}
        state = {"current": revision, "previous": retained_previous, "pending": sorted(pending)}
        save_state(state_path, state)
        for expired in state["pending"]:
            remove_package(root, expired)
        save_state(state_path, {**state, "pending": []})
        return {"current": revision, "previous": retained_previous, "removed": state["pending"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    initialize = commands.add_parser("initialize")
    initialize.add_argument("revision")
    initialize.add_argument("previous")
    commands.add_parser("plan")
    commands.add_parser("finalize").add_argument("revision")
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.exit(1, "Run on the company server with sudo.\n")
    os.umask(0o077)
    try:
        result = run(ROOT, args.action, getattr(args, "revision", None), getattr(args, "previous", None))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, tarfile.TarError, subprocess.SubprocessError) as error:
        parser.exit(1, f"SCRM archive maintenance stopped: {error}\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
