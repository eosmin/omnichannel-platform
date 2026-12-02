#!/usr/bin/env bash
# Removes from an apt archives folder every .deb that the signed index does not vouch for. apt takes a file
# that is already there when its SIZE matches, without hashing it, so a folder restored from a CI cache is
# checked here before apt sees it.
# Usage: ci-verify-apt-archives.sh <output of `apt-get install --print-uris` with an empty folder> <folder>
set -euo pipefail

index=$1
folder=$2

# Fails closed: whatever stops the check (no index, a tool that fails), every package is removed, to be
# downloaded again, and apt checks what it downloads. Only a package that cannot be removed fails the step
discard_all() {
  trap - EXIT
  echo "::warning::the cached apt packages could not be checked: all of them are discarded"
  count=0
  for file in "$folder"/*.deb; do
    [ -e "$file" ] || [ -L "$file" ] || continue
    rm -rf -- "$file"
    count=$((count + 1))
  done
  echo "apt archives: 0 reused, $count discarded"
  exit 0
}
trap discard_all EXIT

# A line is: 'URI' file size ALGORITHM:hash
grep -q "^'" "$index" || exit 1

reused=0
discarded=0
for file in "$folder"/*.deb; do
  [ -e "$file" ] || [ -L "$file" ] || continue
  name=${file##*/}
  expected=$(awk -v name="$name" '/^\047/ && $2 == name { print $4; exit }' "$index")
  # apt writes plain files: a link or a directory is never one of them
  { [ -L "$file" ] || [ -d "$file" ]; } && expected=''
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
    rm -rf -- "$file"
    discarded=$((discarded + 1))
  fi
done
trap - EXIT
echo "apt archives: $reused reused, $discarded discarded"
