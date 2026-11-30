<p align="center">
  <a href="https://englishcompiler.github.io/unaws/"><img src="docs/banner.svg" alt="unaws: AWS in your browser. The real AWS Emulator on Linux compiled to WebAssembly" width="100%"></a>
</p>

<p align="center">
  <a href="https://englishcompiler.github.io/unaws/"><b>Open it →</b></a>
  &nbsp;·&nbsp;
  <a href="https://englishcompiler.github.io/unaws/demo.mp4">Watch the 30 s demo</a>
  &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a>
  &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a>
  &nbsp;·&nbsp;
  <a href="docs/boot-optimization.md">Performance notes</a>
</p>

<p align="center">
  <a href="https://github.com/englishcompiler/unaws/actions/workflows/pages.yml"><img src="https://github.com/englishcompiler/unaws/actions/workflows/pages.yml/badge.svg" alt="Build and publish"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/AWS%20Emulator-latest%20LTS-ff9a3c" alt="AWS Emulator, latest LTS">
  <img src="https://img.shields.io/badge/runs%20on-unkernel%20(Linux%20in%20WebAssembly)-555" alt="Runs on unkernel">
  <img src="https://img.shields.io/badge/browsers-Chrome%20·%20Edge%20·%20Firefox-555" alt="Chrome, Edge, Firefox">
</p>

<p align="center">
  <a href="https://englishcompiler.github.io/unaws/demo.mp4"><img src="docs/demo.gif" alt="Demo: unaws boots in a browser tab; the AWS CLI on the laptop creates a bucket that appears in the console; an ElastiCache Redis cluster is created and redis-cli talks to it at its Endpoint port; tailcat starts and a second helper reaches the tab through it; Close UI" width="100%"></a>
  <br><sub>Real recording of the live site in a fresh browser (<code>scripts/record-demo.ts</code>): real AWS CLI, <code>redis-cli</code> and tailcat. The first boot and a few waits are sped up, and say so on screen.</sub>
</p>

**unaws** runs [AWS's own emulator](https://github.com/aws/aws-emulator),
the same signed binary you would install, inside a browser tab on
[unkernel](https://github.com/pithings/unkernel), a real Linux kernel compiled to WebAssembly.
Open the page and you have about 450 AWS services, including **working databases**
behind RDS and ElastiCache that `psql`, `redis-cli` and your drivers talk to. Point the AWS CLI or any
SDK at it, or click through its resources in a Notion-style console.

- **Nothing to install, no AWS account, no server.** The emulator and everything you create stay in your browser.
- **Your app doesn't know the difference.** It talks to `https://127.0.0.1:9297` like it would to AWS, and to each database at the port its Endpoint reports.
- **Connect from anywhere.** A one-line helper on your computer, or [tailcat](https://github.com/tailscale/tailcat) from any machine with no account, or Tailscale.
- **Fast.** About 13–17 s on a first visit (mostly download), about 2 s afterwards: the tab resumes a snapshot of itself.

## Quick start

Open **[englishcompiler.github.io/unaws](https://englishcompiler.github.io/unaws/)**. The page asks where
your app runs and highlights the best of four ways to connect:

<p align="center"><img src="docs/img/choose.png" alt="Home page: where will your app run? Four highlighted ways to connect (helper, tailcat, no helper, Tailscale) with the recommended one marked" width="100%"></p>

| | Way | Best when | You need | Databases |
| --- | --- | --- | --- | --- |
| 💻 | **Helper** (recommended) | your app runs on this computer | Node 22.6+ | ✅ each at its own port |
| 🐈 | **Tailcat** | the app runs elsewhere: another laptop, CI, a teammate | the [tailcat CLI](https://github.com/tailscale/tailcat/blob/main/INSTALL.md) there | ✅ each at its own port |
| 👀 | **No helper** | you just want to explore in the console | nothing | console only |
| 🛰️ | **Tailscale** | you already use Tailscale | a Tailscale account | ❌ AWS API only |

**Helper (this computer):**

```sh
npx github:englishcompiler/unaws        # opens the page, paired; listens on 127.0.0.1
source ~/.aws/unaws/env.sh               # endpoint, certificate, dummy keys
aws s3 mb s3://my-bucket && aws s3 ls    # …or run your tests
```

In Chrome, allow the page to *access other apps and services on this device*
when asked: that's the page reaching the helper on `127.0.0.1`.

**Tailcat (any machine):** click **Start with tailcat** on the page, copy the address it shows, then on the app's machine:

```sh
brew install tailcat                                  # or another install method
npx github:englishcompiler/unaws --tailcat tc…addr    # env files + every port, over one tailcat connection
source ~/.aws/unaws/env.sh
```

No Node there? `tailcat forward <addr> 9297 <database ports…>` works too; the page shows the exact command and a setup snippet for the certificate.

## Databases: real wire protocols, one connection

```sh
aws rds create-db-instance --db-instance-identifier app-db --engine postgres \
  --master-username app --master-user-password app-secret-1 \
  --db-instance-class db.t3.micro --allocated-storage 20 --db-name app
aws rds describe-db-instances --query 'DBInstances[0].Endpoint'   # {"Address": "127.0.0.1", "Port": 41839}
psql "host=127.0.0.1 port=41839 user=app dbname=app sslmode=require"
```

RDS and ElastiCache start **database engines** inside the emulator (they speak
the PostgreSQL, MySQL and Redis wire protocols; PostgreSQL reports itself as 18.3),
each listening on its own port, which the API reports as the Endpoint. The page
watches for them and the helper (or tailcat) opens **the same port on your
computer**, so the Endpoint your code reads just works. All of it travels over
the one connection the page already has: the helper's WebSocket port, or one
tailcat port, multiplexed ([`bridge/mux.mjs`](bridge/mux.mjs)). PostgreSQL and
MySQL require TLS (`sslmode=require`); Redis is plain.

**Share the work across tabs.** Connect → **Open a databases tab** starts a
second tab with its own emulator for RDS and ElastiCache: the engines get their
own CPU thread and memory, and a heavy query can't slow down the rest of AWS.
Your apps and the console reach it through the main tab (`env.sh` gains
`AWS_ENDPOINT_URL_RDS` and `AWS_ENDPOINT_URL_ELASTICACHE`, plain HTTP on
loopback: the helper adds the TLS to that tab); it can stay in the background.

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
| 🧭 **Sidebar tree** | 24 services by category, each expandable into its buckets, tables, functions, users… Search with **⌘K**. |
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
| Database | **DynamoDB** (tables, items as JSON), **RDS** (PostgreSQL, MySQL, MariaDB instances, with connection commands), **ElastiCache** (Redis, Valkey, Memcached clusters) |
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
  app["Your app / AWS CLI / SDK<br/>psql, redis-cli"] -- "127.0.0.1:9297<br/>+ one port per database" --> helper["Helper (npx)<br/>no dependencies"]
  remote["App on another machine"] -- "same ports" --> tchelper["Helper --tailcat<br/>or tailcat forward"]
  helper -- "one WebSocket port<br/>127.0.0.1:9298" --> page
  tchelper -- "one tailcat connection<br/>(Tailscale's relays)" --> page
  subgraph tab["Main browser tab"]
    page["The page<br/>(console, routes)"] -- "vm.connect()" --> kernel["Linux kernel<br/>compiled to WebAssembly"]
    kernel --> emu["aws-emulator<br/>arm64 binary, unmodified<br/>+ Postgres, Redis…"]
  end
  subgraph dbtab["Databases tab (optional)"]
    emu2["its own emulator<br/>RDS, ElastiCache"]
  end
  page -- "MessagePort<br/>(SharedWorker introduces)" --> emu2
  cdn[("GitHub Pages<br/>image parts + boot packs")] -. "lazy, cached" .-> kernel
```

- **The emulator is AWS's own build.** CI downloads the signed `aws-emulator_arm64.deb`, checks its signature, and packs the binary and glibc into a compressed read-only disk image. unkernel's CPU emulator runs the arm64 binary on a real Linux kernel, so there is nothing to port.
- **The helper carries bytes, not requests.** A web page can't accept connections, so the helper accepts them on every port the page lists (the API, each database, the databases tab) and passes each one into the tab, then into the emulator. TLS stays end to end. It pairs with the page through a random token in the URL fragment (never sent to a server) and only accepts the page's origin.
- **tailcat** is compiled to WebAssembly and runs in a worker in the tab, so the tab itself is a tailcat server: its address is the key, there is no account or control plane, and traffic goes through Tailscale's DERP relays.
- **Tabs cooperate.** A SharedWorker keeps the list of unaws tabs and hands a `MessagePort` from one to another; connections then flow directly between tabs, with flow control.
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

The helper writes `~/.aws/unaws/` once the page is up (and again when a databases tab opens or closes: source it again):

| File | For |
| --- | --- |
| `env.sh`, `env.ps1`, `.env` | `AWS_ENDPOINT_URL` (and `AWS_ENDPOINT_URL_RDS` / `_ELASTICACHE` with a databases tab), certificate, region and dummy credentials |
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

Helper options: `--port`, `--ws-port`, `--dir`, `--no-open`, `--page`, `--origin`, `--tailcat ADDR`, `--tailcat-bin` (`--help`).
If a database's port is taken on your computer, the helper picks a free one and says so (the page shows it too).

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

A web page can make connections but can't accept them, so something has to
listen for your app. On your computer that's the helper, one file with no
dependencies. On any other machine, tailcat does it (`tailcat forward`, or the
helper with `--tailcat`); with Tailscale the tab joins your tailnet instead.
</details>

<details>
<summary><b>How do databases work when the page has a single connection?</b></summary>

Every app connection, to any port, is carried over that one connection and
labelled with its port: one WebSocket per connection on the helper's port
9298, or many streams multiplexed over one tailcat connection to port 9299.
On your side the helper listens on each port the page lists, so clients like
`psql` and `redis-cli` connect to plain `127.0.0.1:<port>` and need no
changes. Plain `tailcat forward` also works, port by port.
</details>

<details>
<summary><b>Are the databases real PostgreSQL and Redis?</b></summary>

They are the engines AWS Emulator ships: they speak the real wire protocols,
so `psql`, `redis-cli`, `pg`, `psycopg`, JDBC and Redis clients work, and
PostgreSQL reports version 18.3. Small differences show at the edges (an
unnamed `sum(x)` column keeps that name, Redis reports version 7.1), so treat
them like any emulator: good for tests, not a stand-in for checking
engine-specific behaviour. Tested here: PostgreSQL and Redis end to end, MySQL's
handshake.
</details>

<details>
<summary><b>Is the tailcat address safe to share?</b></summary>

Treat it like a password: whoever has it can use this emulator (it carries
the key that the connection is encrypted with). Connect → **New address**
retires it.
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
npm run tailcat          # the page's tailcat listener (Go 1.27 → WebAssembly)
npm run dev              # http://localhost:5173
node bridge/unaws-helper.mjs --page http://localhost:5173/
npm test                 # helper relay and routes, the multiplexer, the boot path against a flaky CDN
npm run smoke            # AWS CLI calls through a running helper
npm run e2e              # Chromium: helper, Postgres + Redis, databases tab, tailcat (needs aws, redis-cli, tailcat)
node scripts/record-demo.ts   # re-record the demo (Playwright)
```

| Path | What |
| --- | --- |
| `image/` | builds the image from AWS's signed package; records the boot and warm packs |
| `bridge/` | the helper (`npx`) and the multiplexer, no dependencies |
| `tailcat/` | tailcat for the browser (Go, built to WebAssembly) |
| `web/src/` | the page: boot, quick start, routes, tabs (mesh), tailcat, Tailscale, the UI |
| `web/src/console/` | the console: HTTPS client, generic service pages, service specs |
| `test/`, `scripts/e2e.ts` | helper and multiplexer tests, flaky-CDN boot test, AWS CLI smoke suite, browser end-to-end |
| `.github/workflows/pages.yml` | build, test, publish; republish on new emulator releases |

## Limits

- One CPU and 1 GiB of guest memory: fine for tests, slower than a native emulator for heavy work.
- Databases are reached through the helper or tailcat; over Tailscale only the AWS API is. With plain `tailcat forward`, rerun it after adding a database (the helper's `--tailcat` mode follows by itself).
- tailcat traffic goes through public relays: fine for tests, about 0.1–0.3 s per round trip.
- The first call to a service in a session can take a few seconds while its code is decompressed; later calls are fast.
- The site is on GitHub Pages: a soft limit of 100 GB of traffic a month, and a first visit downloads about 110 MB.

## Credits and licences

This project's code is [MIT](LICENSE).

- [AWS Emulator](https://github.com/aws/aws-emulator) is © Amazon.com, Inc. or its affiliates: CC0-1.0, with Apache-2.0 vendored code and the [third-party licences](https://englishcompiler.github.io/unaws/image/THIRD_PARTY_LICENSES) in its package.
- [unkernel](https://github.com/pithings/unkernel) by Pooya Parsa: MIT and GPL-2.0.
- glibc: LGPL-2.1+, from Debian's `glibc` source package (its copyright file is published next to the image).
- [subtls](https://github.com/jawj/subtls) by George MacKerron: MIT (vendored, with a certificate-pinning patch).

Not affiliated with or endorsed by Amazon Web Services.
