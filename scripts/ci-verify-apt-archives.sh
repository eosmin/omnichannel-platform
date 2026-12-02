#!/usr/bin/env bash
# Removes from an apt archives folder every .deb that the signed index does not vouch for. apt takes a file
# that is already there when its SIZE matches, without hashing it, so a folder restored from a CI cache is
# checked here before apt sees it.
# Usage: ci-verify-apt-archives.sh <output of `apt-get install --print-uris` with an empty folder> <folder>
set -euo pipefail

index=$1
folder=$2

# A line is: 'URI' file size ALGORITHM:hash
if ! grep -q "^'" "$index"; then
  echo "::error::apt listed no package in $index" >&2
  exit 1
fi

reused=0
discarded=0
for file in "$folder"/*.deb; do
  [ -e "$file" ] || continue
  name=${file##*/}
  expected=$(awk -v name="$name" '$2 == name { print $4; exit }' "$index")
  case "$expected" in
    SHA256:*) actual="SHA256:$(sha256sum <"$file" | cut -d' ' -f1)" ;;
    SHA512:*) actual="SHA512:$(sha512sum <"$file" | cut -d' ' -f1)" ;;
    # Not listed, or only a weak hash: downloaded again, and apt checks what it downloads
    *) actual='' ;;
  esac
  if [ -n "$actual" ] && [ "$actual" = "$expected" ]; then
    reused=$((reused + 1))
  else
    echo "discarding $name"
    rm -f -- "$file"
    discarded=$((discarded + 1))
  fi
done
echo "apt archives: $reused reused, $discarded discarded"
