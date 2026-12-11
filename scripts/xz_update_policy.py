"""Decide whether an upstream XZ release can be proposed."""

import argparse
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

TAG = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
GHSA = re.compile(r"GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}")
UTC_TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
UPSTREAM = "https://github.com/tukaani-project/xz"


def version(tag: str) -> tuple[int, ...]:
    match = TAG.fullmatch(tag)
    if not match:
        raise ValueError("expected a canonical XZ release tag")
    return tuple(map(int, match.groups()))


def utc_timestamp(value: str) -> datetime:
    if not UTC_TIMESTAMP.fullmatch(value):
        raise ValueError("expected a UTC publication timestamp")
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def evaluate(args: argparse.Namespace) -> dict[str, str]:
    current = json.loads(args.pin.read_text())["version"]
    release = json.loads(args.release.read_text())
    target = release["tagName"]
    pinned_version = version(current)
    next_version = version(target)
    if release["isDraft"] is not False or release["isPrerelease"] is not False:
        raise ValueError("XZ release must be published and stable")

    now = utc_timestamp(args.now)
    published = utc_timestamp(release["publishedAt"])
    if published > now:
        raise ValueError("XZ release has a future publication timestamp")

    eligible_at = published + timedelta(days=14)
    advisory_url = ""
    if args.tag or args.advisory_id:
        if args.tag != target or not GHSA.fullmatch(args.advisory_id) or args.advisory is None:
            raise ValueError("a security exception requires a matching release tag and advisory")
        advisory = json.loads(args.advisory.read_text())
        if (
            advisory["ghsa_id"] != args.advisory_id
            or advisory["state"] != "published"
            or advisory["withdrawn_at"] is not None
        ):
            raise ValueError("security advisory must be the requested active published advisory")

        for entry in advisory["vulnerabilities"]:
            package = entry["package"]
            patched = entry["patched_versions"] or ""
            if package["name"] != "xz" or package["ecosystem"] != "":
                continue
            if target not in {f"v{tag.strip().removeprefix('v')}" for tag in patched.split(',')}:
                continue
            affected = re.fullmatch(r"<=\s*(v?\d+\.\d+\.\d+)", entry["vulnerable_version_range"])
            if next_version == pinned_version or (
                affected
                and pinned_version <= version(f"v{affected[1].removeprefix('v')}") < next_version
            ):
                advisory_url = f"{UPSTREAM}/security/advisories/{args.advisory_id}"
                break
        if not advisory_url:
            raise ValueError("security advisory must cover the current XZ pin and patch the target")

    if next_version < pinned_version:
        raise ValueError("upstream candidate is older than the XZ pin")
    status = "up_to_date"
    if next_version > pinned_version:
        status = "eligible" if advisory_url or now >= eligible_at else "waiting_for_age"
    return {
        "current": current,
        "latest": target,
        "status": status,
        "eligible_at": eligible_at.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "advisory_url": advisory_url,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pin", type=Path, default=Path("xz-version.json"))
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--now", required=True)
    parser.add_argument("--tag", default="")
    parser.add_argument("--advisory-id", default="")
    parser.add_argument("--advisory", type=Path)
    args = parser.parse_args()
    try:
        decision = evaluate(args)
    except (ValueError, KeyError, TypeError, OSError, AttributeError, OverflowError):
        parser.exit(1, "XZ update rejected. Check the release and security advisory metadata.\n")
    print(json.dumps(decision))


if __name__ == "__main__":
    main()
