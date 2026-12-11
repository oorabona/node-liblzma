import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "xz_update_policy.py"
IDENTIFIER = "GHSA-vhhh-g38j-pr8q"
RELEASE = {
    "tagName": "v5.8.5",
    "publishedAt": "2026-12-03T18:00:46Z",
    "isDraft": False,
    "isPrerelease": False,
}
VULNERABILITY = {
    "package": {"name": "xz", "ecosystem": ""},
    "vulnerable_version_range": "<= 5.8.4",
    "patched_versions": "5.8.5",
}
ADVISORY = {
    "ghsa_id": IDENTIFIER,
    "state": "published",
    "withdrawn_at": None,
    "vulnerabilities": [VULNERABILITY],
}


def run_policy(
    now: str = "2026-12-11T00:00:00Z",
    pin: str = "v5.8.4",
    release: dict = RELEASE,
    advisory: dict | None = None,
    tag: str = "",
    advisory_id: str = "",
) -> subprocess.CompletedProcess[str]:
    with tempfile.TemporaryDirectory() as directory:
        fixtures = Path(directory)
        (fixtures / "pin.json").write_text(json.dumps({"version": pin}))
        (fixtures / "release.json").write_text(json.dumps(release))
        command = [
            sys.executable, str(SCRIPT), "--pin", "pin.json", "--release", "release.json",
            "--now", now, "--tag", tag, "--advisory-id", advisory_id,
        ]
        if advisory is not None:
            (fixtures / "advisory.json").write_text(json.dumps(advisory))
            command.extend(("--advisory", "advisory.json"))
        return subprocess.run(command, cwd=fixtures, capture_output=True, text=True, timeout=10)


class XzUpdatePolicyTest(unittest.TestCase):
    def outcome(self, result: subprocess.CompletedProcess[str]) -> dict:
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def rejects(self, result: subprocess.CompletedProcess[str]) -> None:
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertIn("XZ update rejected", result.stderr)

    def test_waits_until_the_fourteenth_day(self):
        before = self.outcome(run_policy(now="2026-12-17T18:00:45Z"))
        self.assertEqual(before["status"], "waiting_for_age")
        self.assertEqual(before["eligible_at"], "2026-12-17T18:00:46Z")
        self.assertEqual(before["advisory_url"], "")
        self.assertEqual(
            self.outcome(run_policy(now="2026-12-17T18:00:46Z"))["status"], "eligible"
        )

    def test_accepts_the_applicable_security_exception_early(self):
        result = self.outcome(run_policy(advisory=ADVISORY, tag="v5.8.5", advisory_id=IDENTIFIER))
        self.assertEqual(result["status"], "eligible")
        self.assertEqual(
            result["advisory_url"],
            "https://github.com/tukaani-project/xz/security/advisories/GHSA-vhhh-g38j-pr8q",
        )

    def test_invalid_or_inapplicable_advisories_fail_closed(self):
        variants = [
            {**ADVISORY, "state": "draft"},
            {**ADVISORY, "withdrawn_at": "2026-12-04T00:00:00Z"},
            {key: value for key, value in ADVISORY.items() if key != "withdrawn_at"},
            {**ADVISORY, "ghsa_id": "GHSA-abcd-efgh-ijkl"},
            {**ADVISORY, "vulnerabilities": [{**VULNERABILITY, "patched_versions": "5.8.6"}]},
            {**ADVISORY, "vulnerabilities": [{**VULNERABILITY, "vulnerable_version_range": "<= 5.8.3"}]},
            {**ADVISORY, "vulnerabilities": [{**VULNERABILITY, "vulnerable_version_range": "<= 5.8.5"}]},
            {**ADVISORY, "vulnerabilities": [{**VULNERABILITY, "vulnerable_version_range": "<= 5.8.4, >= 5.0.0"}]},
            {**ADVISORY, "vulnerabilities": [{**VULNERABILITY, "package": {"name": "other", "ecosystem": ""}}]},
            {**ADVISORY, "vulnerabilities": [{**VULNERABILITY, "package": {"name": "xz", "ecosystem": "windows"}}]},
        ]
        for advisory in variants:
            with self.subTest(advisory=advisory):
                self.rejects(run_policy(advisory=advisory, tag="v5.8.5", advisory_id=IDENTIFIER))
        self.rejects(run_policy(advisory=ADVISORY, tag="v5.8.5"))
        self.rejects(run_policy(advisory=ADVISORY, tag="v5.8.6", advisory_id=IDENTIFIER))

    def test_requires_canonical_published_release_metadata(self):
        for field in ("isDraft", "isPrerelease"):
            with self.subTest(field=field):
                self.rejects(run_policy(release={**RELEASE, field: True}))
                self.rejects(run_policy(release={key: value for key, value in RELEASE.items() if key != field}))
        for value in (None, "2026-12-32T18:00:46Z", "2026-12-16T18:00:46Z"):
            with self.subTest(published_at=value):
                self.rejects(run_policy(release={**RELEASE, "publishedAt": value}))
        self.rejects(run_policy(release={**RELEASE, "tagName": "v5.8.5\nnew_version=true"}))

    def test_does_not_replace_an_equal_or_newer_pin(self):
        self.assertEqual(self.outcome(run_policy(pin="v5.8.5"))["status"], "up_to_date")
        self.assertEqual(
            self.outcome(run_policy(pin="v5.8.5", advisory=ADVISORY, tag="v5.8.5", advisory_id=IDENTIFIER))[
                "status"
            ],
            "up_to_date",
        )
        self.rejects(run_policy(pin="v5.8.5", tag="v5.8.5"))
        withdrawn = {**ADVISORY, "withdrawn_at": "2026-12-04T00:00:00Z"}
        self.rejects(run_policy(pin="v5.8.5", advisory=withdrawn, tag="v5.8.5", advisory_id=IDENTIFIER))
        wrong_patch = {**ADVISORY, "vulnerabilities": [{**VULNERABILITY, "patched_versions": "5.8.6"}]}
        self.rejects(run_policy(pin="v5.8.5", advisory=wrong_patch, tag="v5.8.5", advisory_id=IDENTIFIER))
        self.rejects(run_policy(now="2026-12-03T18:00:45Z", advisory=ADVISORY, tag="v5.8.5", advisory_id=IDENTIFIER))
        self.rejects(run_policy(pin="v5.8.6"))
        self.rejects(run_policy(pin="v5.8.6", advisory=ADVISORY, tag="v5.8.5", advisory_id=IDENTIFIER))


if __name__ == "__main__":
    unittest.main()
