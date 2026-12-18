# Deploying Boards

Boards is one Node process: it serves the pages, holds each open board in memory so that edits
reach everyone instantly over WebSockets, and saves boards and uploads to a folder. That shape
decides how it should be hosted.

> **Boards are now kept in a SQLite database (`data/wipboard.db`).** That suits running it from a PC
> (the sections further down) as it is. The Cloud Run setup below mounts a Cloud Storage bucket as the
> data folder, and a database cannot live on a bucket mount: it needs file locking, which a bucket does
> not have. Until the Cloud Run setup keeps the database on the container's own disk and copies it to
> the bucket as it changes (Litestream does this), use the PC setup.

**Google Cloud Run**, with a Cloud Storage bucket mounted as the data folder and Google
Identity-Aware Proxy (IAP) for sign-in. It matches the existing setup (Cloud Run server that wakes
on request, Cloud Storage buckets, autodeploy from GitHub). See the note above before using it.

## What the app expects from its host

| Need | Why | How Cloud Run provides it |
| --- | --- | --- |
| Long-lived connections | Live cursors and edits are WebSockets | Supported; set the request timeout to the maximum (60 min). Browsers reconnect by themselves when a connection ends |
| **Exactly one instance** | The open board lives in that process's memory. Two instances would each hold a different copy | `--max-instances 1` |
| A folder that survives restarts | `data/wipboard.db`, `data/uploads` | A Cloud Storage bucket mounted at `/data` (see the note above) |
| Light uploads | Heavy video is compressed on the uploader's own machine (H.264, 1080p, at most 12 Mbps) before it is sent, so the server never encodes anything. The file it was made from follows it up and is kept as well, up to `WIPBOARD_MAX_UPLOAD_MB` | Size the bucket for the originals, or lower the limit to keep only what is light |
| Requests under the front end's size cap | Cloud Run limits a request body (32 MiB over HTTP/1 at the time of writing) | The app already uploads files in 8 MB pieces and joins them on the server |
| Clean shutdown | Edits are saved 0.8 s after the last change | On SIGTERM the app writes everything still unsaved, including a save it was in the middle of, before it exits |
| A health check | | `GET /healthz` answers `ok` without a login |

Scale to zero is fine: boards are in the bucket, so a cold start just reloads them. Anyone connected
at that moment reconnects on their own.

## Deploy

Replace `REGION`, `BUCKET` and `PROJECT_NUMBER`.

```bash
# 1. a bucket for boards and uploads
gcloud storage buckets create gs://BUCKET --location=REGION --uniform-bucket-level-access

# 2. deploy straight from this repo (Cloud Build uses the Dockerfile)
gcloud run deploy wipboard --source . --region REGION \
  --no-allow-unauthenticated --iap \
  --max-instances 1 --timeout 3600 --concurrency 250 --memory 1Gi \
  --add-volume name=data,type=cloud-storage,bucket=BUCKET \
  --add-volume-mount volume=data,mount-path=/data \
  --set-env-vars AUTH_MODE=iap,IAP_AUDIENCE=/projects/PROJECT_NUMBER/locations/REGION/services/wipboard
```

Then, once:

```bash
# let the service read and write the bucket (use the service account the service runs as)
gcloud storage buckets add-iam-policy-binding gs://BUCKET \
  --member=serviceAccount:RUNTIME_SERVICE_ACCOUNT --role=roles/storage.objectUser

# IAP must be allowed to invoke the service
gcloud run services add-iam-policy-binding wipboard --region REGION \
  --member=serviceAccount:service-PROJECT_NUMBER@gcp-sa-iap.iam.gserviceaccount.com --role=roles/run.invoker

# who may open the boards (repeat per person, or bind a Google group)
gcloud iap web add-iam-policy-binding --member=user:someone@example.com \
  --role=roles/iap.httpsResourceAccessor --region REGION --resource-type=cloud-run --service wipboard
```

Memory: a mounted bucket buffers about 64 MiB per file being written, so give the service at least
512 Mi, and 1 Gi if several people upload video at once.

### Autodeploy on push to `main`

In the Cloud Run console open the service, choose **Set up continuous deployment**, connect the
GitHub repository, set the branch to `^main$` and the build type to **Dockerfile**. Every push to
`main` then builds and redeploys. The settings above (volume, instance limit, environment) stay on
the service between deployments.

## Settings

All optional locally; the ones in bold matter when deployed.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4680` (`8080` in the container) | Cloud Run sets this itself |
| `HOST` | `0.0.0.0` | Interface to listen on |
| **`WIPBOARD_DATA`** | `./data` (`/data` in the container) | Where boards and uploads are saved |
| `WIPBOARD_MAX_UPLOAD_MB` | `1024` | Largest accepted file |
| **`AUTH_MODE`** | `none` | `none` (everyone, picks a display name), `password` (name plus one shared password), `google` (Google accounts on an allow list, own PC) or `iap` (Google Cloud IAP) |
| **`IAP_AUDIENCE`** | | Required with `iap`: `/projects/PROJECT_NUMBER/locations/REGION/services/SERVICE_NAME` |
| `ALLOWED_EMAILS` | | Optional extra list, comma separated, narrower than who IAP admits |
| `ALLOWED_DOMAINS` | | Same, by domain, e.g. `myreze.com` |
| `SITE_PASSWORD` | | With `AUTH_MODE=password`: the one password everybody types with their name |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | | With `AUTH_MODE=google`: the OAuth client from Google Cloud Console |
| `PUBLIC_URL` | | With `AUTH_MODE=google`: the address people use, no trailing slash. Also used for share links |
| `ADMIN_EMAILS` | | With `google` or `iap`: comma separated emails of the first admins, who can open `/admin` and make others admins there |
| `ANTHROPIC_API_KEY` | | Optional: a Claude API key (console.anthropic.com), to have Claude suggest names when importing and in batch edit. Never sent to the pages |
| `AI_MODEL` | `claude-haiku-5-5` | Optional: the Claude model, e.g. `claude-sonnet-5-5` |
| `SESSION_SECRET` | made once, kept in `data/.session-secret` | Signs sign-in cookies; set it only to share sessions between restarts of different data folders |

With `AUTH_MODE=iap` the app checks the signed token Google adds to every request and refuses anything
without a valid one. People are then named from their Google account (cursor labels, presence), and
the name prompt disappears. The check is in `auth.js` and covered by `npm test`.

## Running it from your own PC with one shared password (simplest)

No Google, no domain, no cloud account. Everyone types their **name** and **one password** you choose.

1. In `.env` set `AUTH_MODE=password` and `SITE_PASSWORD=<the password>` (see `.env.example`), then run `start.bat`.
2. Install Cloudflare's tunnel program once: `winget install Cloudflare.cloudflared`.
3. Run `tunnel.bat`. Among its output is an address like `https://something-random.trycloudflare.com`.
   Share that address and the password. It works for anyone, anywhere, with nothing opened on your router.
4. The address changes every time `tunnel.bat` is started, and stops working when its window is closed.
   Read-only links made from that address stop working with it. A fixed address needs a domain (see below).

Good to know: the name is only a label. Anyone who knows the password can type any name, and two people who type the
same name share one Personal workspace. Wrong passwords are slowed down (8 tries per 10 minutes per address), and changing
`SITE_PASSWORD` signs everybody out. Cloudflare's free quick tunnels are meant for testing, with no uptime promise.

Wrong passwords are counted per visitor. Behind a tunnel every visitor's connection comes from the tunnel, so tell
the server which tunnel is passing along who they are: add `TRUST_PROXY=cloudflare` to `.env` for a Cloudflare tunnel
(it then believes Cloudflare's `CF-Connecting-IP`), or `TRUST_PROXY=1` for another proxy that adds `X-Forwarded-For`.
Without it, everyone coming through the tunnel shares one count. Do not set it when nothing sits in front of the
server: anyone could then claim to be anyone.

The server answers only to the addresses it knows: its own machine's names and addresses, `PUBLIC_URL`, and
`*.trycloudflare.com`. A fixed tunnel name that is not `PUBLIC_URL` goes in `ALLOWED_HOSTS` (comma separated).

## Running it from your own PC, for people outside (Google sign-in)

No cloud account needed for the app itself. Three parts: Google sign-in, a public address, and a
tunnel to this PC.

**1. Google sign-in.** In the [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
(any project, free) create an *OAuth client ID* of type *Web application*. Under *Authorised redirect
URIs* add `PUBLIC_URL/auth/callback` (for example `https://boards.example.com/auth/callback`; add
`http://localhost:4680/auth/callback` as well to try it on this PC). Copy `.env.example` to `.env` and fill in
the client ID and secret, `PUBLIC_URL`, and who may sign in (`ALLOWED_EMAILS`, `ALLOWED_DOMAINS`).
Restart with `start.bat`. Strangers are sent to a sign-in page; a Google account not on the list is refused.
Changes to the list take effect on restart.

**2. A public address and tunnel.** The simplest safe route is a
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/):
a domain on Cloudflare (about $10 a year) and a tunnel that sends `boards.example.com` to
`http://localhost:4680`. It makes only an outbound connection, so no router ports are opened, and it
provides HTTPS. Make it once:

```bat
cloudflared tunnel login
cloudflared tunnel create boards
cloudflared tunnel route dns boards boards.example.com
```

`login` opens Cloudflare in the browser to choose the domain; `create` writes the tunnel's secret to
`%USERPROFILE%\.cloudflared`. From then on `tunnel.bat` finds the tunnel named `boards` (another name
goes in the `TUNNEL` variable) and carries it, instead of a quick tunnel, for as long as its window is open.
If the address shows Cloudflare's "There is nothing here yet" page, something else on the domain
answers first: a holding page for a new domain is often a Worker with a route for `*.example.com/*`.
Remove that route (Workers Routes, under the domain in the Cloudflare dashboard). Do not add Cloudflare Access in front:
the app does its own sign-in, and read-only links and presentation links (`/s/...`, `/p/...`) must stay reachable without one. Set `HOST=127.0.0.1` in
`.env` so the tunnel is the only way in from outside (people on your own network then use the public address too,
and so do you: a sign-in made on `localhost` would land on the public address), and `TRUST_PROXY=cloudflare`.

**3. Keep it up.** The PC must stay awake and on. Back up the `data` folder; it holds every board and upload.

### Links

On a board, **Share** turns on a link such as `PUBLIC_URL/s/<secret>`. Anyone holding it can watch the
board live and open images and videos, with no sign-in. What else they may do is set in the same dialog:
nothing more, read the team's comments, or also comment. They can never change the board: the server
accepts nothing from them but a pointer, the laser and, when allowed, new comments and replies; it ignores
the rest, not just the buttons being hidden. They give a name when they open the link and show to the team
as a pointer carrying it; nobody vouches for that name, so their comments are marked as from a guest. A
link can end after a set time, **New link** replaces it and stops the old one at once, and turning it off
kills it and disconnects whoever is watching; any change to it reaches people already watching straight
away. Treat a link like a password: whoever has it can see the board. Links work in `none`, `password`
and `google` modes, not behind IAP.

Uploaded files are served under hard-to-guess names. They load for signed-in people, and for a browser that has
just opened a live read-only link, and for nobody else.

## Using Vercel and Next.js instead

It can be done, but it is a larger change than it looks, because the part that needs rewriting is the
server rather than the pages:

- A Vercel function is not one shared long-lived process. Vercel has announced WebSocket support in
  beta, but board state would still need to live somewhere every function can reach, so we would add
  a realtime service (Liveblocks, PartyKit, Ably) or move live state into a database.
- Request bodies to a function are small, so uploads would go straight from the browser to object
  storage (Vercel Blob or the Cloud Storage buckets) using signed URLs.
- Sign-in would be Clerk rather than IAP. `auth.js` is the one file that decides who is signed in, so a
  Clerk check could slot in next to `iap`.

If the team prefers that route, the canvas code (`public/`) carries over; the server, storage and
sync would be rebuilt around those services. Cloud Run needs none of that, which is why it is the
default here.

## Run it locally

```bash
npm install
npm start        # http://localhost:4680, data in ./data
npm test         # sign-in, uploads, live sync, workspaces, read-only links, presenting
```
