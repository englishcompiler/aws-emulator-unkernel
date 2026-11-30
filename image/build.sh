#!/usr/bin/env bash
# Build the emulator disk image that unkernel boots: AWS Emulator's prebuilt
# aarch64 binary plus the few glibc libraries it links against, in one
# LZMA-compressed erofs image. No distro image is needed: the page boots
# unkernel's own base system and runs the binary through the bundled ld.so.
#
#   image/build.sh [OUT_DIR]        (default: dist/image)
#
# Needs: curl, gpg, ar (binutils or macOS), tar, xz, mkfs.erofs (erofs-utils), python3.
# Writes OUT_DIR/emulator.erofs and OUT_DIR/image.json.
set -euo pipefail

OUT=${1:-dist/image}
WORK=${WORK:-$(mktemp -d)}
EMU_URL=${EMU_URL:-https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/latest/aws-emulator_arm64.deb}
# AWS's package signing key, as the AWS Emulator user guide publishes it.
AWS_KEY_URL=https://downloads.aws.com/keys/gpg/current.asc
AWS_KEY_FPR=98BCF336A3BE53B734E967C52E5BF49BD940F624
DEBIAN_POOL=https://deb.debian.org/debian/pool/main/g/glibc/
# Cluster size: 16 KiB measured best (boot time vs bytes read), see docs/boot-optimization.md.
LZMA_CLUSTER=${LZMA_CLUSTER:-16384}

mkdir -p "$OUT" "$WORK"/{emu,libc,stage/bin,stage/lib}
log() { printf '[image] %s\n' "$*" >&2; }

# 1. AWS Emulator package, signature checked against the published fingerprint
#    (gpgv with a keyring file: no agent, no home directory).
log "downloading $EMU_URL"
curl -fsSLo "$WORK/emu.deb" "$EMU_URL"
curl -fsSLo "$WORK/emu.deb.sig" "$EMU_URL.sig"
curl -fsSLo "$WORK/aws.asc" "$AWS_KEY_URL"
gpg --batch --quiet --with-colons --import-options show-only --import "$WORK/aws.asc" 2>/dev/null \
	| grep -q "^fpr:::::::::$AWS_KEY_FPR:" || { log "AWS signing key fingerprint mismatch"; exit 1; }
gpg --batch --quiet --dearmor < "$WORK/aws.asc" > "$WORK/aws.gpg"
gpgv --keyring "$WORK/aws.gpg" "$WORK/emu.deb.sig" "$WORK/emu.deb" 2>/dev/null \
	|| { log "aws-emulator package signature does not verify"; exit 1; }
log "signature ok"
(cd "$WORK/emu" && ar x ../emu.deb && tar -xf data.tar.* && tar -xf control.tar.* ./control)
EMU_VERSION=$(sed -n 's/^Version: //p' "$WORK/emu/control")
log "aws-emulator $EMU_VERSION"

# 2. glibc from Debian 13 (trixie): the newest deb13uN point release in the pool.
LIBC_DEB=$(curl -fsSL "$DEBIAN_POOL" | grep -o 'libc6_2\.41-[0-9]*+deb13u[0-9]*_arm64\.deb' | sort -uV | tail -1)
[ -n "$LIBC_DEB" ] || { log "no Debian 13 libc6 arm64 package found in $DEBIAN_POOL"; exit 1; }
log "glibc from $LIBC_DEB"
curl -fsSLo "$WORK/libc.deb" "$DEBIAN_POOL$LIBC_DEB"
(cd "$WORK/libc" && ar x ../libc.deb && tar -xf data.tar.*)

# 3. Stage: /bin/aws-emulator, /lib/{ld.so, libc, libm, libpthread, libdl}, licenses.
cp "$WORK/emu/opt/aws-emulator/bin/aws-emulator" "$WORK/stage/bin/"
cp "$WORK/emu/opt/aws-emulator/THIRD_PARTY_LICENSES" "$WORK/stage/"
for l in ld-linux-aarch64.so.1 libc.so.6 libm.so.6 libpthread.so.0 libdl.so.2; do
	src=$(find "$WORK/libc" -name "$l" | head -1)
	[ -n "$src" ] || { log "missing $l in $LIBC_DEB"; exit 1; }
	cp -L "$src" "$WORK/stage/lib/$l"
done
cp "$WORK/libc/usr/share/doc/libc6/copyright" "$WORK/stage/GLIBC_COPYRIGHT"
printf 'aws-emulator %s\nglibc %s (Debian source package glibc)\n' "$EMU_VERSION" "${LIBC_DEB#libc6_}" > "$WORK/stage/VERSIONS"

# 4. The image. 4 KiB blocks (the guest's page size; macOS mkfs defaults to 16 KiB).
log "mkfs.erofs (lzma, ${LZMA_CLUSTER}-byte clusters)"
SOURCE_DATE_EPOCH=0 mkfs.erofs -b4096 -zlzma,6 -C"$LZMA_CLUSTER" -T0 --all-root -L kwemu \
	-U 00000000-0000-4000-8000-000000000000 "$OUT/emulator.erofs" "$WORK/stage" >/dev/null

cp "$WORK/stage/THIRD_PARTY_LICENSES" "$WORK/stage/GLIBC_COPYRIGHT" "$WORK/stage/VERSIONS" "$OUT/"
python3 -I - "$OUT" "$EMU_VERSION" "${LIBC_DEB}" <<'EOF'
import hashlib, json, os, sys
out, ver, libc = sys.argv[1:4]
p = os.path.join(out, "emulator.erofs")
h = hashlib.sha256()
with open(p, "rb") as f:
    for b in iter(lambda: f.read(1 << 20), b""): h.update(b)
json.dump({"emulator": ver, "glibc": libc, "size": os.path.getsize(p), "sha256": h.hexdigest()},
          open(os.path.join(out, "image.json"), "w"), indent=2)
print(json.dumps({"emulator": ver, "size": os.path.getsize(p)}))
EOF
[ -n "${KEEP_WORK:-}" ] || rm -rf "$WORK"
