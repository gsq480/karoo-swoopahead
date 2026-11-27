"""Send Magpie Alert's reports to Swoop Ahead's import route, 8 at a time.

    python3 tools/import-magpiealert.py ~/magpie/magpie_geocoded.csv              # live service
    python3 tools/import-magpiealert.py FILE --base http://127.0.0.1:8788 --limit 20 # a local test

The CSV comes from ~/magpie (magpie_fetcher.py, then geocode.py). Each report's
uid is magpiealert-<attack id>, so a rerun counts nothing twice. The admin
passphrase is read from the Mac's Keychain (swoopahead-admin-passphrase) and
never printed. Each new spot is named by street and suburb, with no house number.
"""
import argparse
import csv
import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo

BATCH = 8  # the import route's limit
SYDNEY = ZoneInfo("Australia/Sydney")


def passphrase():
    return subprocess.run(
        ["security", "find-generic-password", "-s", "swoopahead-admin-passphrase", "-w"],
        capture_output=True, text=True, check=True).stdout.strip()


def spot_name(location):
    """'19 Cedar Cres, Kawungan QLD 4655' -> 'Cedar Cres, Kawungan'."""
    parts = [p.strip() for p in location.split(",") if p.strip() and p.strip() != "Australia"]
    if not parts:
        return None
    suburb = re.sub(r"\s+(ACT|NSW|NT|QLD|SA|TAS|VIC|WA)\b.*$", "", parts[-1]).strip()
    street = parts[-2] if len(parts) >= 2 else ""
    street = re.sub(r"^((unit|lot)\s+)?[\d/\-]+[a-z]?(-[a-z])?\s+", "", street, flags=re.I).strip()
    name = ", ".join(p for p in (street, suburb) if p)
    return name[:60] or None


def to_utc(local):
    """'2026-11-26 15:46' (taken as Sydney time) -> ISO UTC."""
    dt = datetime.strptime(local, "%Y-%m-%d %H:%M").replace(tzinfo=SYDNEY)
    return dt.astimezone(ZoneInfo("UTC")).strftime("%Y-%m-%dT%H:%M:%SZ")


def send(base, key, batch):
    req = urllib.request.Request(
        f"{base}/api/admin/import",
        data=json.dumps({"source": "magpiealert", "reports": batch}).encode(),
        # Cloudflare refuses Python's default User-Agent (error 1010), so name the tool.
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}",
                 "User-Agent": "swoopahead-import/0.1"},
        method="POST")
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            body = e.read().decode(errors="replace")[:200]
            if e.code in (401, 400):
                sys.exit(f"Refused with HTTP {e.code}: {body}")
            print(f"    HTTP {e.code}, retry {attempt + 1}", flush=True)
        except Exception as e:
            print(f"    {e}, retry {attempt + 1}", flush=True)
        time.sleep(5 * (attempt + 1))
    sys.exit("Gave up after 4 tries. Rerun: reports already sent count once.")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("csv")
    ap.add_argument("--base", default="https://swoopahead.pages.dev")
    ap.add_argument("--limit", type=int, help="send only the first N reports")
    args = ap.parse_args()

    rows = list(csv.DictReader(open(args.csv, encoding="utf-8-sig")))
    rows = [r for r in rows if r.get("lat") and r.get("Attack ID") and r.get("Date")]
    rows.sort(key=lambda r: r["Date"])  # oldest first, so a spot is named by its first report
    if args.limit:
        rows = rows[:args.limit]
    reports = [{
        "lat": float(r["lat"]), "lng": float(r["lng"]), "at": to_utc(r["Date"]),
        "uid": f"magpiealert-{r['Attack ID']}", "name": spot_name(r["Location"]),
    } for r in rows]

    key = passphrase()
    totals = {"added": 0, "repeats": 0, "refused": 0, "new_spots": 0}
    for i in range(0, len(reports), BATCH):
        result = send(args.base, key, reports[i:i + BATCH])
        for k in totals:
            totals[k] += result.get(k, 0)
        if (i // BATCH) % 25 == 0:
            print(f"[{i + BATCH}/{len(reports)}] {totals}", flush=True)
        time.sleep(0.2)
    print(f"Done, {len(reports)} sent: {totals}", flush=True)


if __name__ == "__main__":
    main()
