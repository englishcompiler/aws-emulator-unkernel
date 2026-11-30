# Booting AWS Emulator on unkernel: what was measured and why it's built this way

All numbers are from an 8-core Apple Silicon Mac (Node 26 and Chrome), AWS
Emulator 1.0.828 to 1.0.888, unkernel 0.3.0-261129. "Ready" means the
emulator accepts a TLS connection on port 9297.

## The binary

AWS ships `aws-emulator_arm64.deb` (211 MB compressed). Its one file,
`/opt/aws-emulator/bin/aws-emulator`, is a 1.19 GB stripped PIE linked only
against glibc (`libc`, `libm`, `libpthread`, `libdl`, `ld-linux-aarch64`):

| Section | Size |
| --- | --- |
| `.text` | 568 MB |
| `.data.rel.ro` | 197 MB |
| `.rodata` | 173 MB |
| `.rela.dyn` | 107 MB (4,461,372 relative relocations) |
| `.eh_frame` + `.gcc_except_table` | 124 MB |

unkernel runs unmodified aarch64 Linux binaries, so there is no code port:
the work is packaging and getting the bytes to the browser quickly.

## Where boot time goes

| Experiment | Result |
| --- | --- |
| Debian distro, binary over 9p (first try) | ready 3.3 s after launch; reads 360 MB of the binary |
| `aws-emulator --version` (all 4.46 M relocations, then exit) | 0.3 s warm: relocation is **not** the cost, so no prelinking |
| Launch to ready | 3.5 to 5 s: building the router (about 450 service crates registering) |
| Debian vs no distro | Debian adds a 57 MB image for nothing: the binary needs only glibc |

So the emulator's own start (CPU) is about 5 s, and the rest is bytes.

## Bytes: the image

The image is an erofs file system holding the binary, glibc's 5 files from
Debian 13 and the licences. The kernel's erofs supports LZMA and
uncompressed data only (deflate and LZ4 images fail to mount or to run).

| Image | Size | Read to ready | Launch to ready |
| --- | --- | --- | --- |
| uncompressed | 1190 MB | 374 MB | 4.1 s |
| LZMA, 128 KiB clusters | 251 MB | 58.9 MB | 6.3 to 7.0 s |
| LZMA, 64 KiB clusters | 263 MB | 48.5 MB | 5.5 to 5.8 s |
| LZMA, 32 KiB clusters | 278 MB | 42.2 MB | 5.9 to 6.5 s |
| **LZMA, 16 KiB clusters** | **299 MB** | **38.1 MB** | **4.8 to 5.8 s** |

16 KiB clusters decompress the least data per page fault, so they're both
the smallest read and the fastest boot.

## Bytes: round trips (the packs)

In a browser, a lazily read image costs one HTTP range request per page
fault, so latency, not bandwidth, would dominate: 38 MB as thousands of small
requests. `image/trace.ts` boots the image under Node with a disk that
records every chunk read, then writes the chunks into files that the page
streams in one request each:

| Chunk size | Boot set |
| --- | --- |
| 4 KiB (exact) | 38.3 MB |
| 16 KiB | 40.3 MB |
| **32 KiB (used)** | **42.8 MB** (1316 chunks) |
| 64 KiB | 46.7 MB |
| 256 KiB (unkernel's default) | 65.3 MB |

- **boot pack** (43 MB): everything starting the emulator and its first TLS
  handshake reads.
- **warm pack** (about 60 MB): what the first calls to every service the
  console covers read beyond that (their list calls, plus creating and
  invoking a Lambda function, whose runtime alone is about 15 MB), streamed
  in the background after the boot pack. Recording the function runtime cut
  a first-visit invoke from 12.6 s to 6.8 s; the rest is CPU.

The page marks every packed chunk as pending in unkernel's `HttpBase`, so a
guest read waits for its pack instead of making its own request; anything
not packed is read lazily as before. Packs are kept in Cache Storage, and
all files are named by content hash, so a redeploy never mixes two builds.

## The CDN: why the image is in parts

GitHub Pages' CDN answers a Range request on a cold edge only after it has
filled the whole file from origin. Right after a deploy, the first range of
the single 299 MB image file waited about 30 s and then got HTTP 503 (the
same request took 5 s from a terminal, then 40 ms once the edge had it).
Every deploy empties the edges again.

So the image is published as 18 parts of 16 MiB, read by the page's own
range reader (`web/src/partsimage.ts`): each request times out after 20 s
and is retried up to 5 times with backoff, and an interrupted pack resumes.
`test/image.test.ts` boots the page's path against a server that answers
every other request with 503: the emulator still comes up, with no failed
reads.

A read of a chunk that a pack will deliver waits for the pack at most
150 ms, then fetches the chunk itself: the boot's reads vary a little from
run to run, and a chunk the trace saw late must not hold the boot until the
stream gets there.

Packs are named by their own content hash, not the image's: each trace
records a slightly different warm set (the boot set has come out identical
so far), and a browser that applied a cached pack with another build's chunk
list fed the binary wrong bytes and it crashed at start. `packs.json` is
revalidated on every visit for the same reason.

## Snapshots: the quick start

unkernel can snapshot a running machine. A snapshot taken after the emulator
is ready is 420 MB raw and **56 MB gzipped**, and restoring it is ready in
about 1.5 s.

Shipping one snapshot with the site would give every visitor the same TLS
private key and credentials, and a snapshot is tied to one kernel build. So
the page makes its own instead: after the first boot in a browser it
snapshots the machine (the emulator keeps running), gzips it with
`CompressionStream` and stores it in Cache Storage. Later visits restore it.
Tailscale mode always boots fresh, because the certificate has to name the
tailnet address.

## Result

| | Local server (Chrome) | Live site (GitHub Pages, fresh browser) |
| --- | --- | --- |
| First visit | 7.5 s | 13.0 to 17.1 s (13.5 MB kernel and 43 MB boot pack first; the warm pack follows in the background) |
| Repeat visit, packs cached | 5.6 to 6.3 s | |
| Repeat visit, quick start | **1.6 s** | about 2 s |

On a real network the first visit adds the time to download about 57 MB
(13.5 MB kernel, 43 MB boot pack).

## Ideas not taken (yet)

- **Prelinking** the binary at a fixed address: saves at most 0.3 s.
- **A slimmer binary** with only popular services: needs a from-source build
  (about 100 GB of disk) and a custom router, and loses the "every API" point.
- **A shared snapshot**: see above.
- **Several CPUs**: the router build is single-threaded; SMP also needs a
  cross-origin-isolated page, which GitHub Pages can't serve without a
  service-worker shim.
