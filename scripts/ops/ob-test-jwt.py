#!/usr/bin/python3
"""ob-test-jwt — mint a short-lived session token for one test account.

WHY THIS EXISTS
---------------
JWT_SECRET signs every user session. It is deliberately NOT in
/etc/ob-agent/env-get-allow, because an agent that can read it can mint a
token for ANY wallet address and impersonate that user. That is the correct
posture, and it must stay.

The IPFS upload smoke test needs one real authenticated request as a known
test account. This root-owned one-shot is the narrowest way to allow it:

  * it refuses to run unless euid is 0;
  * it accepts exactly one name, from a fixed table of three test accounts
    (alan, beth, carl) — never rick, never an arbitrary address;
  * it reads JWT_SECRET through /usr/local/bin/ob-env (root-only, the same
    store the gateways use) and holds it only in this process's memory;
  * it prints ONLY the token, never the secret, and the token expires in
    5 minutes.

The secret is never written to disk, never placed in the environment, and
never printed. The token is a bearer credential for the named test account
for five minutes; treat it as sensitive.

INSTALL (founder, on the server, as root)
-----------------------------------------
The agent account cannot install this (its sudoers grants NOPASSWD only for
/usr/local/sbin/ob-agent). Install it as root, then grant the agent account
sudo -n for this one file:

    install -o root -g root -m 0755 ob-test-jwt.py /usr/local/sbin/ob-test-jwt
    printf '%s\n' 'omnirick ALL=(root) NOPASSWD: /usr/local/sbin/ob-test-jwt' \
      > /etc/sudoers.d/zz-ob-test-jwt
    chmod 0440 /etc/sudoers.d/zz-ob-test-jwt
    visudo -cf /etc/sudoers.d/zz-ob-test-jwt

USAGE
-----
    sudo -n /usr/local/sbin/ob-test-jwt alan

No arguments beyond the name. Output is one line: the JWT.
"""

import base64
import hashlib
import hmac
import json
import os
import secrets
import subprocess
import sys
import time

# Fixed test identities. These are DB identities used for tests; they are not
# the founder's account and never include "rick".
USERS = {
    "alan": ("0x2ADeE9a4336917Ec6b2Ff10Ef0DAE3fa810576d0", "alan@omnibazaar.com"),
    "beth": ("0x94c660FAd1D6F48bFe681c89e6a063c79A2ED95a", "beth@omnibazaar.com"),
    "carl": ("0x70C9aCd75d7A4fa8B492cbCDACEeC6B7E4ddff89", "carl@omnibazaar.com"),
}

OB_ENV = "/usr/local/bin/ob-env"
TOKEN_TTL_SECONDS = 300


def b64url(raw: bytes) -> str:
    """Base64url without padding, as JWT requires."""
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def die(message: str) -> "None":
    """Exit non-zero with a message that never contains secret material."""
    print(f"ob-test-jwt: {message}", file=sys.stderr)
    raise SystemExit(2)


def read_store(name: str) -> str:
    """Read one value from the root-only store, stripping one trailing newline."""
    try:
        proc = subprocess.run(
            [OB_ENV, "get", name],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError as err:
        die(f"cannot run {OB_ENV}: {err}")
    if proc.returncode != 0:
        die(f"{OB_ENV} get {name} failed with exit {proc.returncode}")
    value = proc.stdout[:-1] if proc.stdout.endswith(b"\n") else proc.stdout
    if len(value) == 0:
        die(f"{name} is empty in the store")
    return value.decode("utf-8")


def read_secret() -> str:
    """Read JWT_SECRET from the root-only store."""
    return read_store("JWT_SECRET")


def open_session(sid: str, refresh_jti: str, address: str, username: str) -> None:
    """Create the matching auth session row so the gateway guard accepts the token."""
    env = {
        "PGPASSWORD": read_store("DB_PASSWORD"),
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
    }
    host = read_store("DB_HOST")
    port = read_store("DB_PORT")
    user = read_store("DB_USER")
    sql = (
        "INSERT INTO auth_refresh_revocations "
        "(jti, address, username, refresh_jti, created_at, last_active_at, "
        "expires_at, revoked_at, ip_address, user_agent) VALUES "
        f"('{sid}', '{address}', '{username}', '{refresh_jti}', NOW(), NOW(), "
        "NOW() + INTERVAL '5 minutes', NULL, 'ob-test-jwt', 'ob-test-jwt')"
    )
    try:
        proc = subprocess.run(
            [
                "/usr/bin/psql",
                "-h", host,
                "-p", port,
                "-U", user,
                "-d", "omnibazaar_shared",
                "-v", "ON_ERROR_STOP=1",
                "-q",
                "-c", sql,
            ],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
    except OSError as err:
        die(f"cannot run psql: {err}")
    if proc.returncode != 0:
        die("failed to create test session row (is the auth_refresh_revocations migration applied?)")


def mint(secret: str, address: str, username: str, email: str, sid: str) -> str:
    """Build an HS256 JWT with the same claims the login route mints."""
    now = int(time.time())
    header = {"alg": "HS256", "typ": "JWT"}
    payload = {
        "address": address,
        "username": username,
        "email": email,
        "jti": secrets.token_hex(16),
        "sid": sid,
        "typ": "access",
        "iat": now,
        "exp": now + TOKEN_TTL_SECONDS,
        "iss": "omnibazaar-validator",
        "aud": "omnibazaar-api",
    }
    signing_input = (
        b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
        + "."
        + b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    )
    signature = hmac.new(
        secret.encode("utf-8"), signing_input.encode("ascii"), hashlib.sha256
    ).digest()
    return f"{signing_input}.{b64url(signature)}"


def main(argv: list[str]) -> int:
    if os.geteuid() != 0:
        die("must run as root")
    if len(argv) != 2:
        die("usage: ob-test-jwt <alan|beth|carl>")
    name = argv[1]
    account = USERS.get(name)
    if account is None:
        die(f"unknown test account {name!r}; allowed: {', '.join(sorted(USERS))}")
    address, email = account
    sid = secrets.token_hex(24)
    refresh_jti = secrets.token_hex(16)
    open_session(sid, refresh_jti, address, name)
    token = mint(read_secret(), address, name, email, sid)
    print(token)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
