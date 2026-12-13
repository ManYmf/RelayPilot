"""Assign the two Headscale tags only after verifying the policy and node IDs."""

import argparse
import json
import subprocess
from pathlib import Path


def headscale(*args):
    return subprocess.run(
        ["docker", "compose", "exec", "-T", "headscale", "headscale", *args],
        cwd=Path(__file__).resolve().parent,
        check=True,
        timeout=30,
        stdout=subprocess.PIPE,
        encoding="utf-8",
    ).stdout


def verify_policy():
    headscale("policy", "check", "--file", "/etc/headscale/policy.json")
    tags = ["tag:relay-a", "tag:relay-b"]
    expected = {
        "tagOwners": {tag: [] for tag in tags},
        "grants": [
            {"src": [tag], "dst": [tags[1 - index]], "ip": ["tcp:22"]}
            for index, tag in enumerate(tags)
        ],
    }
    if json.loads(headscale("policy", "get")) != expected:
        raise SystemExit("The pair policy changed. Refusing to assign tags.")


def missing_tags(pair):
    nodes = json.loads(headscale("nodes", "list", "--output", "json"))
    if len(pair) != 2 or not isinstance(nodes, list) or len(nodes) != 2:
        raise SystemExit("Exactly two devices with different IDs are required.")
    if {int(node["id"]) for node in nodes} != set(pair):
        raise SystemExit("The requested IDs do not match the two registered devices.")
    missing = {}
    for node in nodes:
        node_id = int(node["id"])
        if any(node.get(key) for key in (
            "approved_routes", "approvedRoutes", "available_routes", "availableRoutes",
            "subnet_routes", "subnetRoutes",
        )):
            raise SystemExit("Remove all advertised and approved routes first.")
        if not node.get("tags"):
            missing[node_id] = pair[node_id]
        elif node["tags"] != [pair[node_id]]:
            raise SystemExit("An existing tag conflicts with the requested pairing.")
    return missing


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("a", type=int, help="verified numeric ID for device A")
    parser.add_argument("b", type=int, help="verified numeric ID for device B")
    parser.add_argument("--check", action="store_true", help="verify only, without changes")
    args = parser.parse_args()
    pair = {args.a: "tag:relay-a", args.b: "tag:relay-b"}
    verify_policy()
    if not args.check:
        for node_id, tag in missing_tags(pair).items():
            headscale("nodes", "tag", "--identifier", str(node_id), "--tags", tag)
    if missing_tags(pair):
        raise SystemExit("The requested pairing is incomplete.")
    print("Both device IDs, tags, route settings and the TCP 22 policy match.")


if __name__ == "__main__":
    main()
