#!/usr/bin/env python3
"""Resolves merge conflicts in GT translation catalogs (apps/*/src/i18n/translations/*.json).

Both sides only add keys at the end of these flat {key: text} files, so they conflict on nearly every
upstream merge. The resolution is mechanical: upstream's catalog, plus the fork's keys upstream does not
have (the fork's own strings). Run during a conflicted `git merge`, from the repo root; prints the files it
resolved and stages them. Any other conflict is left for a person. `vp run i18n:check` afterwards confirms
the catalogs still match the source.
"""
import json
import subprocess
import sys


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def main() -> int:
    conflicted = git("diff", "--name-only", "--diff-filter=U").split()
    catalogs = [f for f in conflicted if "/i18n/translations/" in f and f.endswith(".json")]
    for path in catalogs:
        try:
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
            merged.setdefault(key, value)
        with open(path, "w", encoding="utf-8") as file:
            file.write(json.dumps(merged, ensure_ascii=False, indent=2))
            if theirs_raw.endswith("\n"):
                file.write("\n")
        git("add", path)
        print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
