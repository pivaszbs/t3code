#!/usr/bin/env python3
"""Resolves merge conflicts in GT translation catalogs (apps/*/src/i18n/translations/*.json).

Both sides only add keys at the end of these flat {key: text} files, so they conflict on nearly every
upstream merge. The resolution is mechanical: upstream's catalog, plus the keys the fork added since the
common ancestor (its own strings). Keys upstream deleted stay deleted. Run during a conflicted `git merge`,
from the repo root; prints the files it resolved and stages them. Any other conflict is left for a person.

`--drop-stale`: reads `vp run i18n:check` output on stdin and removes every key it calls stale (strings
no longer in the source, such as a fork string whose feature upstream replaced) from all of that app's
catalogs. Prints the keys it removed.
"""
import glob
import json
import re
import subprocess
import sys


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def main() -> int:
    conflicted = git("diff", "--name-only", "--diff-filter=U").split()
    catalogs = [f for f in conflicted if "/i18n/translations/" in f and f.endswith(".json")]
    for path in catalogs:
        try:
            try:
                base = json.loads(git("show", f":1:{path}"))
            except subprocess.CalledProcessError:
                base = {}
            ours = json.loads(git("show", f":2:{path}"))
            theirs_raw = git("show", f":3:{path}")
            theirs = json.loads(theirs_raw)
        except (subprocess.CalledProcessError, json.JSONDecodeError) as error:
            print(f"skip {path}: {error}", file=sys.stderr)
            continue
        if not isinstance(ours, dict) or not isinstance(theirs, dict):
            print(f"skip {path}: not a flat catalog", file=sys.stderr)
            continue
        merged = dict(theirs)
        for key, value in ours.items():
            if key not in base:
                merged.setdefault(key, value)
        with open(path, "w", encoding="utf-8") as file:
            file.write(json.dumps(merged, ensure_ascii=False, indent=2))
            if theirs_raw.endswith("\n"):
                file.write("\n")
        git("add", path)
        print(path)
    return 0


def drop_stale(check_output: str) -> int:
    stale = re.findall(r"^(apps/[\w-]+): ([0-9a-f]{16}) .* is stale$", check_output, re.M)
    for app, key in sorted(set(stale)):
        for catalog in sorted(glob.glob(f"{app}/src/i18n/translations/*.json")):
            with open(catalog, encoding="utf-8") as file:
                raw = file.read()
            data = json.loads(raw)
            if key in data:
                del data[key]
                with open(catalog, "w", encoding="utf-8") as file:
                    file.write(json.dumps(data, ensure_ascii=False, indent=2))
                    if raw.endswith("\n"):
                        file.write("\n")
        print(f"{app} {key}")
    return 0


if __name__ == "__main__":
    if "--drop-stale" in sys.argv:
        sys.exit(drop_stale(sys.stdin.read()))
    sys.exit(main())
