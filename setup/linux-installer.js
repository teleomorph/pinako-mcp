// Linux only. Never pass the binary part through a text conversion. The
// offset is in bytes, one-based for tail. Keep stdin free for setup.
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

function header(offset, archiveSize, size, hash) {
  return `#!/bin/sh
set -eu
umask 077
export LC_ALL=C
fail() { echo "Pinako setup: $1" >&2; exit 1; }
for tool in mkdir mktemp chmod rm wc tail gzip sha256sum stat date id flock; do
  command -v "$tool" >/dev/null || fail "missing $tool"
done
case "\${HOME:-}" in /*) ;; *) fail "no home directory";; esac
offset=${offset}
bytes=$(wc -c < "$0")
[ "$bytes" -eq "$((offset + ${archiveSize} - 1))" ] || fail "incomplete installer"
dir="$HOME/.local/share/pinako"
mkdir -p -- "$dir"
uid=$(id -u)
[ "$(stat -c %u -- "$dir")" = "$uid" ] && [ ! -L "$dir" ] || fail "invalid setup folder"

# 9 is held by the wrapper and inherited by its foreground child. After a
# crash collect only old, owner-private copies with neither holder left.
sweep() (
  old=$1
  [ -f "$old" ] && [ ! -L "$old" ] || exit 0
  stem=\${old##*/.pinako-setup-}
  pid=\${stem%%-*}
  suffix=\${stem#*-}
  case "$pid" in ''|0*|*[!0-9]*) exit 0;; esac
  case "$suffix" in *[!a-zA-Z0-9]*) exit 0;; esac
  [ "\${#suffix}" -eq 10 ] || exit 0
  [ -d /proc/self ] && [ ! -e "/proc/$pid" ] || exit 0
  kill -0 "$pid" 2>/dev/null && exit 0
  case "$(stat -c '%u:%h:%a' -- "$old")" in "$uid:1:700"|"$uid:1:600") ;; *) exit 0;; esac
  modified=$(stat -c %Y -- "$old") || exit 0
  [ "$modified" -lt "$cutoff" ] || exit 0
  exec 8< "$old"
  flock -n 8 || exit 0
  [ "$old" -ef /proc/self/fd/8 ] && [ ! -L "$old" ] || exit 0
  rm -f -- "$old"
)
cutoff=$(($(date +%s) - 86400))
for old in "$dir"/.pinako-setup-*-??????????; do sweep "$old" 2>/dev/null || :; done

# Hold a separate, kernel-managed lock across installation and client writes.
# After an interruption the foreground child keeps both locks until it exits.
exec 7< "$dir"
flock -n 7 || fail "another installation is in progress"
tmp=$(mktemp -- "$dir/.pinako-setup-$$-XXXXXXXXXX")
cleanup() {
  if [ ! -L "$tmp" ] && [ "$tmp" -ef /proc/self/fd/9 ]; then rm -f -- "$tmp"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
exec 9< "$tmp"
flock -n 9 || fail "cannot lock temporary program"
tail -c "+$offset" -- "$0" | gzip -dc > "$tmp" || fail "cannot unpack installer"
[ "$(wc -c < "$tmp")" -eq ${size} ] || fail "wrong program length"
actual=$(sha256sum < "$tmp")
[ "\${actual%% *}" = "${hash}" ] || fail "damaged installer"
[ ! -L "$tmp" ] && [ "$tmp" -ef /proc/self/fd/9 ] || fail "temporary program changed"
chmod 700 -- "$tmp"
status=0
"$tmp" --setup "$@" || status=$?
exit "$status"
`;
}

export function linuxInstaller(service) {
  if (!service.length) throw Error('Cannot package an empty service');
  const gzip = gzipSync(service, { level: 9 });
  const hash = createHash('sha256').update(service).digest('hex');
  // Pad after the number. Leading zeros mean octal in shell arithmetic.
  const make = position => Buffer.from(header(String(position).padEnd(10), gzip.length, service.length, hash));
  const offset = make(0).length + 1;
  const script = make(offset);
  if (script.length + 1 !== offset || script.includes(13)) throw Error('Unexpected Linux installer boundary');
  return Buffer.concat([script, gzip]);
}

export function writeLinuxInstaller(service, file) {
  const bytes = linuxInstaller(fs.readFileSync(service));
  fs.writeFileSync(file, bytes, { mode: 0o755 });
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
}
