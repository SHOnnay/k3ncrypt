#!/bin/sh
# Release step: point the landing page's Download button straight at the APK of a GitHub release and update the
# version and SHA-256 shown next to it. Run on main after the release is published, then push main.
#   scripts/update-site-download.sh v0.1.0-beta.38 K3NCRYPT-0.1.0-beta.38.apk <sha256>
set -eu
TAG="$1"; APK="$2"; SHA="$3"
echo "$TAG" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[a-z0-9.]+)?$' || { echo "bad tag"; exit 2; }
echo "$APK" | grep -Eq '^[A-Za-z0-9._-]+\.apk$' || { echo "bad apk name"; exit 2; }
echo "$SHA" | grep -Eq '^[0-9a-f]{64}$' || { echo "bad sha256"; exit 2; }
URL="https://github.com/SHOnnay/k3ncrypt/releases/download/$TAG/$APK"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -L -r 0-0 "$URL")
[ "$CODE" = "200" ] || [ "$CODE" = "206" ] || { echo "release asset not reachable ($CODE): $URL"; exit 3; }
F="$(dirname "$0")/../site/index.html"
VERSION="${TAG#v}"
# -i.bak works on both GNU and BSD (macOS) sed; the backup is removed below.
sed -i.bak -E \
  -e "s#(<a class=\"dl\" href=\")[^\"]*(\")#\1$URL\2#" \
  -e "s#<strong>Android beta [^<]*</strong>#<strong>Android beta $VERSION</strong>#" \
  -e "s#(APK SHA-256 <code[^>]*>)[0-9a-f]{64}(</code>)#\1$SHA\2#" "$F"
rm -f "$F.bak"
grep -c "$URL" "$F" >/dev/null && grep -c "$SHA" "$F" >/dev/null && echo "updated: $VERSION, $URL"
