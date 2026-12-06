"""Exercise the real psql backfill with an isolated, Unix-socket-only PostgreSQL cluster.

Run as a non-root user: python3 -m unittest discover -s deploy/tests
Requires PostgreSQL server tools (pg_config, initdb, pg_ctl, psql).
"""
import json
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / "deploy/migrate-zdr-coldkeys.sql"


def key(letter):
    return letter * 48


def run(args, check=True):
    return subprocess.run(args, check=check, capture_output=True, text=True)


class ColdkeyMigration(unittest.TestCase):
    def setUp(self):
        pg = Path(run(["pg_config", "--bindir"]).stdout.strip())
        tmp = tempfile.TemporaryDirectory(prefix="kitani-zdr-", dir="/tmp")
        self.addCleanup(tmp.cleanup)
        directory = Path(tmp.name)
        data = directory / "pgdata"
        run([pg / "initdb", "-D", data, "-U", "postgres", "-A", "trust", "--no-locale"])
        run([pg / "pg_ctl", "-D", data, "-o", f"-c listen_addresses='' -k {directory}",
             "-l", directory / "pg.log", "-w", "start"])
        self.addCleanup(run, [pg / "pg_ctl", "-D", data, "-w", "-m", "fast", "stop"])
        self.psql = [pg / "psql", "-X", "-U", "postgres", "-h", directory, "-p", "5432", "-d", "postgres",
                     "-qAt", "-v", "ON_ERROR_STOP=1"]
        for filename in ("gateway/schema/101-subnet-zdr.sql", "provider/schema/103-provider.sql"):
            run(self.psql + ["-f", ROOT / filename])

        # A and B were individually enabled. C is a registered sibling without any preference.
        # D was disabled, E isn't registered, and F's latest review rejected the application.
        self.query("""
            INSERT INTO subnet_zdr_providers(hotkey,enabled)
            SELECT repeat(ch,48), ch <> 'D' FROM unnest(ARRAY['A','B','D','E','F']) ch;
            INSERT INTO provider_applications(id,hotkey,status,legal_name,entity,registration_number,address,email,
              hosting_provider,models,signer_name,signer_title,agreement_version,agreement_text,agreement_sha256,
              signed_at,signed_ip,hotkey_message,hotkey_signature,reviewed_at)
            SELECT gen_random_uuid(), repeat(ch,48), CASE WHEN ch='A' THEN 'approved' ELSE 'rejected' END,
              'Test','', '', 'test','test@example.invalid','test','test','test','','v2','fixture','fixture',
              now(),'127.0.0.1','fixture','fixture',now() FROM unnest(ARRAY['A','F']) ch;
        """)
        for filename in ("gateway/schema/104-coldkey-zdr.sql", "provider/schema/104-provider-coldkeys.sql"):
            run(self.psql + ["-f", ROOT / filename])
        owners = {key(c): key("Z") for c in "ABCDF"}
        self.snapshot = {"netuid": 132, "block": 51, "synced_at": time.time() - 1, "owners": owners,
                         "uids": {hotkey: uid for uid, hotkey in enumerate(owners)}}

    def query(self, sql):
        return run(self.psql + ["-c", sql]).stdout.strip()

    def migrate(self, snapshot, apply=True, check=True):
        mode = ["-v", "apply=true"] if apply else []
        return run(self.psql + mode + ["-v", "snapshot=" + json.dumps(snapshot), "-f", MIGRATION], check=check)

    def test_dry_run_then_backfill_and_idempotent_rerun(self):
        self.migrate(self.snapshot, apply=False)
        self.assertEqual(self.query("SELECT count(*) FROM subnet_zdr_legacy_migration"), "0")
        self.assertEqual(self.query("SELECT count(*) FROM subnet_zdr_coldkeys"), "0")
        self.assertEqual(self.query("SELECT count(*) FROM subnet_zdr_providers WHERE enabled"), "4")

        self.migrate(self.snapshot)
        self.assertEqual(self.query("""
            SELECT left(coldkey,1),status,verification_method,verification_source,source_application_id IS NOT NULL
            FROM subnet_zdr_coldkeys
        """), "Z|verified|manual|portal_manual_review|t")
        self.assertEqual(self.query("""
            SELECT left(hotkey,1),left(coldkey,1),enabled,operator_blocked
            FROM subnet_zdr_providers ORDER BY hotkey
        """).splitlines(), ["A|Z|t|f", "B|Z|t|f", "D||f|t", "E||f|f", "F||f|t"])
        self.assertEqual(self.query("SELECT count(*) FROM subnet_zdr_providers WHERE hotkey=repeat('C',48)"), "0")
        self.assertEqual(self.query("SELECT left(coldkey,1) FROM provider_applications WHERE status='approved'"), "Z")
        self.assertEqual(self.query("""
            SELECT left(hotkey,1),outcome FROM subnet_zdr_legacy_migration ORDER BY hotkey
        """).splitlines(), ["A|mapped", "B|mapped", "D|previously_disabled", "E|unregistered", "F|review_required"])

        self.query("UPDATE subnet_zdr_providers SET enabled=false WHERE hotkey=repeat('A',48)")
        self.snapshot["owners"][key("E")] = key("Y")
        self.snapshot["uids"][key("E")] = 6
        self.migrate(self.snapshot)
        self.assertEqual(self.query("SELECT left(hotkey,1) FROM subnet_zdr_providers WHERE enabled"), "B")
        self.assertEqual(self.query("SELECT count(*) FROM subnet_zdr_coldkeys"), "1")
        self.assertEqual(self.query("SELECT count(*) FROM subnet_zdr_legacy_migration"), "5")

    def test_invalid_snapshots_leave_no_partial_changes(self):
        invalid = [
            {"netuid": 1}, {"block": None}, {"synced_at": time.time() - 7200},
            {"owners": {}, "uids": {}}, {"owners": {key("A"): key("Z")}}, {"uids": {}},
            *({"uids": {**self.snapshot["uids"], key("A"): invalid_uid}} for invalid_uid in [None, 1, -1, 1.25, "3"]),
        ]
        for patch in invalid:
            with self.subTest(fields=list(patch)):
                result = self.migrate({**self.snapshot, **patch}, check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.query("SELECT count(*) FROM subnet_zdr_coldkeys"), "0")
                self.assertEqual(self.query("SELECT count(*) FROM subnet_zdr_legacy_migration"), "0")
                self.assertEqual(self.query("SELECT count(*) FROM subnet_zdr_providers WHERE enabled"), "4")
