<p align="center">
  <a href="https://englishcompiler.github.io/aws-emulator-unkernel/"><img src="docs/banner.svg" alt="AWS in your browser: the real AWS Emulator on Linux compiled to WebAssembly" width="100%"></a>
</p>

<p align="center">
  <a href="https://englishcompiler.github.io/aws-emulator-unkernel/"><b>Open it →</b></a>
  &nbsp;·&nbsp;
  <a href="https://englishcompiler.github.io/aws-emulator-unkernel/demo.mp4">Watch the 30 s demo</a>
  &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a>
  &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a>
  &nbsp;·&nbsp;
  <a href="docs/boot-optimization.md">Performance notes</a>
</p>

<p align="center">
  <a href="https://github.com/englishcompiler/aws-emulator-unkernel/actions/workflows/pages.yml"><img src="https://github.com/englishcompiler/aws-emulator-unkernel/actions/workflows/pages.yml/badge.svg" alt="Build and publish"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/AWS%20Emulator-1.0.888-ff9a3c" alt="AWS Emulator 1.0.888">
  <img src="https://img.shields.io/badge/runs%20on-unkernel%20(Linux%20in%20WebAssembly)-555" alt="Runs on unkernel">
  <img src="https://img.shields.io/badge/browsers-Chrome%20·%20Edge%20·%20Firefox-555" alt="Chrome, Edge, Firefox">
</p>

<p align="center">
  <a href="https://englishcompiler.github.io/aws-emulator-unkernel/demo.mp4"><img src="docs/demo.gif" alt="Demo: the emulator boots in a browser tab, the AWS CLI on the laptop creates a bucket that appears in the console, a Lambda function is created and invoked, search, and Close UI" width="100%"></a>
  <br><sub>Real recording of the live site in a fresh browser (<code>scripts/record-demo.ts</code>). The first boot and a few waits are sped up, and say so on screen.</sub>
</p>

**AWS Emulator in your browser** runs [AWS's own emulator](https://github.com/aws/aws-emulator),
the same signed binary you would install, inside a browser tab on
[unkernel](https://github.com/pithings/unkernel), a real Linux kernel compiled to WebAssembly.
Open the page and you have about 450 AWS services. Point the AWS CLI or any
SDK on your laptop at it, or click through its resources in a Notion-style console.

- **Nothing to install, no AWS account, no server.** The emulator and everything you create stay in your browser.
- **Your app doesn't know the difference.** It talks to `https://127.0.0.1:9297` like it would to AWS.
- **Fast.** About 13–17 s on a first visit (mostly download), about 2 s afterwards: the tab resumes a snapshot of itself.

## Quick start

**Just look around:** open **[englishcompiler.github.io/aws-emulator-unkernel](https://englishcompiler.github.io/aws-emulator-unkernel/)**
and click **Start without the helper**. Create buckets, tables, queues and functions from the console.

**Use it from your app:**

```sh
npx github:englishcompiler/aws-emulator-unkernel   # a tiny helper: opens the page, paired
source ~/.aws/emulator-unkernel/env.sh             # endpoint, certificate, dummy keys
aws s3 mb s3://my-bucket && aws s3 ls              # …or run your tests
```

In Chrome, allow the page to *access other apps and services on this device*
when asked: that's the page reaching the helper on `127.0.0.1`.

**From any of your devices:** choose **Over Tailscale** on the page. The tab
joins your tailnet, and the emulator listens on its tailnet address.

## A console for your emulator

<table>
  <tr>
    <td width="50%"><img src="docs/img/s3.png" alt="S3 bucket with folders and files, sidebar tree of services"><br><sub><b>Browse.</b> Every service expands into its live resources.</sub></td>
    <td width="50%"><img src="docs/img/dynamodb.png" alt="DynamoDB table with items"><br><sub><b>Edit.</b> Tables, items, queues, secrets, records…</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/img/lambda.png" alt="Lambda function invoked from the page, with its response"><br><sub><b>Run.</b> Create a Lambda function and invoke it: the code really runs.</sub></td>
    <td width="50%"><img src="docs/img/home.png" alt="Home page with boot status and the service directory"><br><sub><b>Start.</b> Boot status, connection, and every service at a glance.</sub></td>
  </tr>
</table>

| | |
| --- | --- |
| 🧭 **Sidebar tree** | 22 services by category, each expandable into its buckets, tables, functions, users… Search with **⌘K**. |
| 🧰 **Real actions** | Upload and download objects, edit DynamoDB items, send and peek messages, invoke functions, start state machines, put events and records, encrypt and decrypt with KMS, send email. |
| 💻 **Copy-paste snippets** | Every service page shows the same call from the AWS CLI, Python (boto3) and JavaScript (SDK v3). |
| 🧪 **API request** | Signs and sends a call to *any* of the ~450 services, for everything the console doesn't cover. |
| 💾 **Auto-save** | Changes from your apps or the console are snapshotted; a reload resumes with them in about 2 s. |
| ⚡ **Close UI** | Removes the whole interface, leaving one status line. The emulator keeps running; the choice is remembered. |

<details>
<summary><b>Everything the console covers</b></summary>

| Category | Services |
| --- | --- |
| Storage | **S3** (folders, upload, download), **ECR** (repositories, images) |
| Database | **DynamoDB** (tables, items as JSON) |
| Messaging & events | **SQS** (send, peek, purge), **SNS** (publish, subscriptions), **EventBridge** (buses, rules, targets, put event), **Kinesis** (put and read records), **Scheduler** |
| Compute | **Lambda** (create from a generated handler, invoke), **Step Functions** (state machines, executions) |
| Security & identity | **IAM** (users, access keys, roles, policies), **KMS** (keys, aliases, encrypt, decrypt), **Secrets Manager**, **Cognito** (user pools, users, app clients), **Certificate Manager** |
| Management | **Parameter Store**, **CloudWatch Logs**, **CloudWatch Metrics** (data points, alarms), **CloudFormation** (stacks, resources, events) |
| Networking & delivery | **API Gateway** (REST APIs, resources), **Route 53** (zones, records), **SES** (identities, send email) |

Adding a service is a short declarative spec in [`web/src/console/specs.ts`](web/src/console/specs.ts):
list, describe, create, delete, actions and child resources.
</details>

## How it works

```mermaid
flowchart LR
  app["Your app / AWS CLI / SDK<br/>on your laptop"] -- "HTTPS<br/>127.0.0.1:9297" --> helper["Helper (npx)<br/>no dependencies"]
  helper -- "WebSocket<br/>127.0.0.1:9298" --> page
  subgraph tab["Browser tab"]
    page["The page<br/>(console, bridge)"] -- "vm.connect()" --> kernel["Linux kernel<br/>compiled to WebAssembly"]
    kernel --> emu["aws-emulator<br/>arm64 binary, unmodified"]
  end
  cdn[("GitHub Pages<br/>image parts + boot packs")] -. "lazy, cached" .-> kernel
```

- **The emulator is AWS's own build.** CI downloads the signed `aws-emulator_arm64.deb`, checks its signature, and packs the binary and glibc into a compressed read-only disk image. unkernel's CPU emulator runs the arm64 binary on a real Linux kernel, so there is nothing to port.
- **The helper carries bytes, not requests.** A web page can't accept connections, so the helper accepts them and passes each one over a WebSocket into the tab, then into the emulator. TLS stays end to end. It pairs with the page through a random token in the URL fragment (never sent to a server) and only accepts the page's origin.
- **The console speaks HTTPS from inside the page.** It uses TLS 1.3 in JavaScript ([subtls](https://github.com/jawj/subtls), pinned to the emulator's own certificate) and SigV4 signing with WebCrypto, over the same `vm.connect()`.
- **Tailscale** uses unkernel's built-in client (WireGuard over DERP relays), so the tab is a device on your tailnet.

### Why it boots fast

| | |
| --- | --- |
| **Compressed image** | The 1.19 GB binary becomes a 299 MB LZMA erofs image, published as 16 MiB parts that a CDN caches quickly. |
| **Boot pack** | A trace records the 43 MB that starting the emulator reads; the page streams it as one file instead of thousands of range requests. |
| **Warm pack** | What the first calls to common services read is streamed in the background after boot. |
| **Quick start** | After the first boot the tab snapshots itself. Later visits resume in about 2 s, with your resources. |

| First visit | Later visits | Console pages | API calls through the helper |
| --- | --- | --- | --- |
| ~13–17 s (mostly download) | ~2 s | 25–200 ms | ~0.5 s per CLI call (mostly CLI start-up) |

Every number and decision is in [docs/boot-optimization.md](docs/boot-optimization.md).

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
| Java | a trust store with `ca.pem` (`-Djavax.net.ssl.trustStore`) |
| Rust, .NET | `SSL_CERT_FILE` (replaces the system list: for the test process only) |

Authentication is off, so any access key works. Requests still need SigV4
signing, which every SDK does, because that's how the emulator tells
services apart. Trust `ca.pem` per app, never system-wide.

Helper options: `--port`, `--ws-port`, `--dir`, `--no-open`, `--page`, `--origin` (`--help`).

## FAQ

<details>
<summary><b>Is this really AWS?</b></summary>

It's AWS's official [AWS Emulator](https://github.com/aws/aws-emulator), not
AWS itself: a local emulator of the AWS APIs, built for testing. How closely
each service matches AWS is published with every emulator release; the
[AWS Emulator Atlas](https://englishcompiler.github.io/aws-emulator-atlas/) visualises it.
</details>

<details>
<summary><b>Where does my data go?</b></summary>

Nowhere. The emulator runs in your tab; its state lives in your browser's
memory and, for the quick start, in your browser's storage. The helper only
listens on `127.0.0.1`. Telemetry is always off. Don't put real secrets or
production data in it anyway: it's a test tool.
</details>

<details>
<summary><b>Which browsers work?</b></summary>

Chrome, Edge and Firefox on desktop. unkernel needs WebAssembly JSPI, which
Safari doesn't have yet. Each tab uses about 1 GB of memory.
</details>

<details>
<summary><b>Why do I need a helper to connect my app?</b></summary>

A web page can make connections but can't accept them, so something on your
computer has to listen for your app. The helper is one file with no
dependencies. Tailscale is the alternative: the tab joins your tailnet, and
your devices connect to it there.
</details>

<details>
<summary><b>What happens when AWS releases a new emulator?</b></summary>

Every 6 hours CI checks AWS's download. If the package changed, CI rebuilds
the image, re-records the boot and warm packs by booting it, runs the tests
(including the AWS CLI against it), and republishes.
</details>

## Develop

```sh
npm install
npm run image            # dist/image/emulator.erofs (needs curl, gpg, ar, xz, mkfs.erofs ≥ 1.9)
npm run trace            # boot it under Node, record the packs (AWS CLI for the warm tier)
ln -s ../../dist/image web/public/image
npm run dev              # http://localhost:5173
node bridge/aws-emulator-bridge.mjs --page http://localhost:5173/
npm test                 # bridge relay; the page's boot path against a flaky CDN
npm run smoke            # AWS CLI calls through a running helper
node scripts/record-demo.ts   # re-record the demo (Playwright)
```

| Path | What |
| --- | --- |
| `image/` | builds the image from AWS's signed package; records the boot and warm packs |
| `bridge/` | the helper (`npx`), one file, no dependencies |
| `web/src/` | the page: boot, quick start, bridge, Tailscale, the UI |
| `web/src/console/` | the console: HTTPS client, generic service pages, service specs |
| `test/` | bridge relay test, flaky-CDN boot test, AWS CLI smoke suite |
| `.github/workflows/pages.yml` | build, test, publish; republish on new emulator releases |

## Limits

- One CPU and 1 GiB of guest memory: fine for tests, slower than a native emulator for heavy work.
- Only port 9297 is carried by the helper. Services that open servers of their own (databases, WebSocket APIs) listen inside the tab.
- The first call to a service in a session can take a few seconds while its code is decompressed; later calls are fast.
- The site is on GitHub Pages: a soft limit of 100 GB of traffic a month, and a first visit downloads about 110 MB.

## Credits and licences

This project's code is [MIT](LICENSE).

- [AWS Emulator](https://github.com/aws/aws-emulator) is © Amazon.com, Inc. or its affiliates: CC0-1.0, with Apache-2.0 vendored code and the [third-party licences](https://englishcompiler.github.io/aws-emulator-unkernel/image/THIRD_PARTY_LICENSES) in its package.
- [unkernel](https://github.com/pithings/unkernel) by Pooya Parsa: MIT and GPL-2.0.
- glibc: LGPL-2.1+, from Debian's `glibc` source package (its copyright file is published next to the image).
- [subtls](https://github.com/jawj/subtls) by George MacKerron: MIT (vendored, with a certificate-pinning patch).

Not affiliated with or endorsed by Amazon Web Services.
