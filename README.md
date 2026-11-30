# AWS Emulator in your browser

**[Open it](https://englishcompiler.github.io/aws-emulator-unkernel/)**

The real [AWS Emulator](https://github.com/aws/aws-emulator) runs in a browser
tab on [unkernel](https://github.com/pithings/unkernel), Linux compiled to
WebAssembly. Your app runs on your computer as usual and talks to the
emulator through an ordinary `https://127.0.0.1:9297` endpoint, or over
Tailscale. No Docker, no AWS account, no server: the emulator and its data
stay in your browser.

```sh
npx github:englishcompiler/aws-emulator-unkernel     # opens the page, paired
source ~/.aws/emulator-unkernel/env.sh               # in your app's shell
aws s3 mb s3://my-bucket && aws s3 ls                # or run your tests
```

## How it works

```
your app ──https──▶ 127.0.0.1:9297 ─┐  bridge helper (npx, no dependencies)
                                    │  WebSocket on 127.0.0.1:9298
                                    ▼
             browser tab ─▶ unkernel (Linux on wasm) ─▶ aws-emulator (aarch64, unmodified)
```

- **The emulator** is AWS's own signed `aws-emulator_arm64.deb`, unmodified.
  unkernel runs aarch64 Linux binaries on its own CPU emulator inside a real
  Linux kernel compiled to WebAssembly. The image adds glibc from Debian 13
  and nothing else: no distro.
- **The bridge**: a web page can't accept connections, so the helper does it
  for the page and carries each connection over a WebSocket into the tab,
  then into the emulator with unkernel's `vm.connect()`. TLS stays end to
  end: the helper only moves bytes. It pairs with the page through a random
  token in the URL fragment (never sent to a server), and only accepts the
  page's origin.
- **Tailscale**: the tab can also join your tailnet as a device (unkernel's
  built-in Tailscale client, relayed over DERP), and the emulator then binds
  its tailnet address. Any device of yours can use it, with no helper.
- **Fast boot**: see [docs/boot-optimization.md](docs/boot-optimization.md).
  The first visit downloads about 57 MB before the emulator starts, about 6 s
  of CPU later it's ready, and later visits resume a snapshot in about 1.5 s.

## Using it from your app

The helper writes `~/.aws/emulator-unkernel/` once the page is up:

| File | For |
| --- | --- |
| `env.sh`, `env.ps1`, `.env` | `AWS_ENDPOINT_URL`, certificate, region and dummy credentials |
| `ca.pem` | the emulator's self-signed certificate (new for every fresh boot) |

| SDK | Certificate setting (all in `env.sh`) |
| --- | --- |
| AWS CLI, boto3, Go v2 | `AWS_CA_BUNDLE` |
| JavaScript v3 (Node) | `NODE_EXTRA_CA_CERTS` |
| Java | a trust store with `ca.pem`, via `-Djavax.net.ssl.trustStore` |
| Rust, .NET | `SSL_CERT_FILE` (replaces the system list: set it for the test process only) |

Authentication is off: any access key works, but requests still need SigV4
signing (every SDK does that), because that's how the emulator tells
services apart. Trust `ca.pem` per app, never system-wide.

Helper options: `--port`, `--ws-port`, `--dir`, `--no-open`, `--page`,
`--origin` (`--help` lists them).

## Develop

```sh
npm install
npm run image            # dist/image/emulator.erofs (needs curl, gpg, ar, xz, mkfs.erofs)
npm run trace            # boot it under Node, record the packs (AWS CLI for the warm tier)
ln -s ../../dist/image web/public/image
npm run dev              # http://localhost:5173
node bridge/aws-emulator-bridge.mjs --page http://localhost:5173/
npm test                 # bridge tests
npm run smoke            # AWS CLI calls through a running bridge
```

The workflow in `.github/workflows/pages.yml` does the same on every push,
and every 6 hours republishes if AWS has published a new emulator package.

## Limits

- Chrome, Edge and Firefox (unkernel needs WebAssembly JSPI).
- Chrome asks once whether the page may "access other apps and services on
  this device" (the helper on 127.0.0.1): allow it, or the page waits at
  "pairing". Until you answer, Chrome holds the connection without an error.
- One CPU, 1 GiB of guest memory. Big workloads will be slower than a native
  emulator; this is for tests and trying things.
- Services that start servers of their own (databases, WebSocket APIs) listen
  inside the tab; only port 9297 is carried by the helper.
- The site is on GitHub Pages, which has a soft limit of 100 GB of traffic a
  month: each first visit costs about 90 MB.

## Licences

This project's code is MIT. AWS Emulator is © Amazon.com, Inc. or its
affiliates, CC0-1.0 with Apache-2.0 vendored code and the third-party
licences in its package (published next to the image). unkernel is MIT and
GPL-2.0. glibc is LGPL-2.1+ (Debian's `glibc` source package; its copyright
file is published next to the image). Telemetry is always off.

Not affiliated with or endorsed by Amazon Web Services. Don't put real
secrets or production data in it.
