#!/usr/bin/env bash
# Makes a throwaway Android signing key and points EAS at it through
# credentials.json, for the CI builds (the `e2e` and `e2e-staging` profiles,
# which set `android.credentialsSource: local`).
#
# Why: with remote credentials, `eas build --local` downloads the release
# keystore and its password into the job it runs, and when that job fails
# eas-cli prints the whole job, base64-encoded, into the Actions log. This
# repository is public, so that log was readable by anyone signed in to GitHub
# (December 2026). An APK signed with a fresh key per run installs just as well
# on the emulator, and nothing else ever installs it.
#
# Writes credentials.json and .ci-signing/ at the project root, both
# gitignored. Safe to run locally before `eas build --local --profile e2e`.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
dir="$root/.ci-signing"
keystore="$dir/throwaway.keystore"
alias=throwaway
password=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')

mkdir -p "$dir"
rm -f "$keystore"
keytool -genkeypair -v \
  -keystore "$keystore" \
  -storetype PKCS12 \
  -alias "$alias" \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -storepass "$password" -keypass "$password" \
  -dname "CN=Wildlife Watcher CI throwaway" >/dev/null 2>&1

cat > "$root/credentials.json" <<EOF
{
  "android": {
    "keystore": {
      "keystorePath": ".ci-signing/throwaway.keystore",
      "keystorePassword": "$password",
      "keyAlias": "$alias",
      "keyPassword": "$password"
    }
  }
}
EOF

echo "Throwaway keystore written to .ci-signing/, credentials.json points at it"
