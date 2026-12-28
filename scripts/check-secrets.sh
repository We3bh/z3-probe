#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || (cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd))"
cd "$REPO_ROOT"

FAILURES=0

info() {
  echo "[secrets-check] $*"
}

fail() {
  echo "[SECRETS-CHECK FAIL] $*" >&2
  FAILURES=$((FAILURES + 1))
}

HOST_PATH_RE='(/home/[a-zA-Z0-9._-]+|/Users/[a-zA-Z0-9._-]+|[Cc]:\\+Users\\+[a-zA-Z0-9._-]+)'
TOKEN_RE='((ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{16,})'
Z3_CREDENTIAL_RE='(AGE-SECRET-KEY-1[A-Za-z0-9]{20,}|__cookie__:[A-Za-z0-9+/=_-]{8,}|zip32seedfp1[a-z0-9]{20,}|secret-extended-key-(main|test)[a-z0-9]{20,})'
ASSIGNED_SECRET_RE='(-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----|^[[:space:]]*(rpcpassword|pwhash)[[:space:]]*[:=][[:space:]]*["'\'']?[^"'\''[:space:]<\[$][^"'\''\r\n]{3,}|Authorization:[[:space:]]*(Basic|Bearer)[[:space:]]+[A-Za-z0-9+/=._-]{8,})'

while IFS= read -r -d '' file; do
  [[ -f "$file" ]] || continue
  [[ "$file" == "scripts/check-secrets.sh" ]] && continue

  if [[ "$file" != tests/* && "$file" != src/shared/sanitizer/* ]]; then
    if HITS="$(grep -InE "$HOST_PATH_RE" "$file" || true)" && [[ -n "$HITS" ]]; then
      fail "Hardcoded workstation path detected in $file:"
      echo "$HITS" >&2
    fi
  fi

  if [[ "$file" != tests/* ]]; then
    if HITS="$(grep -InE "$TOKEN_RE" "$file" || true)" && [[ -n "$HITS" ]]; then
      fail "Third-party credential or API token detected in $file:"
      echo "$HITS" >&2
    fi
  fi

  [[ "$file" == tests/* ]] && continue

  if [[ "$file" != src/shared/sanitizer/* ]]; then
    if HITS="$(grep -InE "$Z3_CREDENTIAL_RE" "$file" || true)" && [[ -n "$HITS" ]]; then
      fail "Zcash/Z3 secret material detected in $file:"
      echo "$HITS" >&2
    fi
  fi

  if [[ "$file" != "src/server/bundle/bundleSanitizer.ts" && "$file" != src/shared/sanitizer/* ]]; then
    if HITS="$(grep -InE "$ASSIGNED_SECRET_RE" "$file" || true)" && [[ -n "$HITS" ]]; then
      fail "Private key or hardcoded secret assignment detected in $file:"
      echo "$HITS" >&2
    fi
  fi
done < <(git ls-files --cached --others --exclude-standard -z)

if command -v gitleaks >/dev/null 2>&1; then
  info "Running optional gitleaks scan..."
  GITLEAKS_CFG="$(mktemp)"
  trap 'rm -f "$GITLEAKS_CFG"' EXIT
  cat >"$GITLEAKS_CFG" <<'EOF'
[extend]
useDefault = true

[allowlist]
description = "Allow synthetic test fixtures and sanitizer rule definitions"
paths = [
  '''^tests/''',
  '''^src/server/bundle/bundleSanitizer\.ts$''',
  '''^src/shared/sanitizer/''',
  '''^scripts/check-secrets\.sh$''',
  '''^\.git/''',
  '''^node_modules/''',
  '''^dist/''',
]
EOF
  if git rev-parse --verify HEAD >/dev/null 2>&1; then
    if ! gitleaks detect --source "$REPO_ROOT" --config "$GITLEAKS_CFG" --no-banner --redact --exit-code 1; then
      fail "gitleaks detected potential secret(s) in repository history."
    fi
  else
    if ! gitleaks detect --no-git --source "$REPO_ROOT" --config "$GITLEAKS_CFG" --no-banner --redact --exit-code 1; then
      fail "gitleaks detected potential secret(s) in working tree."
    fi
  fi
fi

if (( FAILURES > 0 )); then
  echo "[SECRETS-CHECK] $FAILURES check(s) failed." >&2
  exit 1
fi

info "All repository secret and host-path checks passed."
