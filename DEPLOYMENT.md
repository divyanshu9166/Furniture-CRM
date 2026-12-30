# Production Deployment Guide

This document outlines the steps to deploy the Furniture CRM to a VPS using Docker Compose, Nginx as a reverse proxy, and system cron for automated tasks.

## 1. Environment Variables

Create a `.env` file in the root directory with the following variables:

```env
# Database
POSTGRES_USER=postgres
POSTGRES_PASSWORD=your_secure_password
POSTGRES_DB=furniturecrm

# Auth
NEXTAUTH_SECRET=your_nextauth_secret
CRM_API_SECRET=your_api_secret_for_cron
DOMAIN=my-crm-project.duckdns.org

# Cloudflare R2 Storage
R2_ACCOUNT_ID=your_account_id
R2_ACCESS_KEY_ID=your_access_key
R2_SECRET_ACCESS_KEY=your_secret_key
R2_BUCKET_NAME=furniture-crm
R2_PUBLIC_URL=https://pub-your-id.r2.dev

# AI / voice agent
AI_AGENT_NAME=anushka
GEMINI_API_KEY=your_gemini_key
GEMINI_MODEL=gemini-3.5-flash-lite
GEMINI_MAX_OUTPUT_TOKENS=48
SARVAM_API_KEY=your_sarvam_key
SARVAM_TTS_MODEL=bulbul:v3
SARVAM_TTS_SPEAKER=pooja
SARVAM_TTS_PACE=1.03
SARVAM_TTS_TEMPERATURE=0.55
SARVAM_TTS_MIN_BUFFER_SIZE=20
SARVAM_TTS_MAX_CHUNK_LENGTH=80
VAD_MIN_SPEECH_DURATION=0.12
VAD_MIN_SILENCE_DURATION=0.25
VAD_PREFIX_PADDING_DURATION=0.20
VAD_ACTIVATION_THRESHOLD=0.62
AGENT_MIN_ENDPOINTING_DELAY=0.20
SESSION_MIN_ENDPOINTING_DELAY=0.20
SESSION_MIN_INTERRUPTION_DURATION=0.60
SESSION_MIN_INTERRUPTION_WORDS=2
LIVEKIT_URL=wss://your-client-project.livekit.cloud
LIVEKIT_API_KEY=your_client_livekit_api_key
LIVEKIT_API_SECRET=your_client_livekit_api_secret
OUTBOUND_SIP_TRUNK_ID=your_livekit_vobiz_outbound_trunk_id
VOBIZ_SIP_DOMAIN=your_vobiz_sip_domain_if_used_for_transfer
DEFAULT_TRANSFER_NUMBER=+91XXXXXXXXXX
```

## 2. Nginx Configuration

The server should have Nginx installed and configured to proxy requests to the Docker container.

### Example Nginx Server Block (`/etc/nginx/sites-available/my-crm-project.duckdns.org`)

```nginx
server {
    listen 80;
    server_name my-crm-project.duckdns.org;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name my-crm-project.duckdns.org;

    ssl_certificate /etc/letsencrypt/live/my-crm-project.duckdns.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/my-crm-project.duckdns.org/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

## 3. Automated Tasks (Cron)

Set up system cron jobs to trigger the CRM's internal alerts.

Run `crontab -e` and add the following:

```cron
# Stock alerts every morning at 9 AM
0 9 * * * curl -X GET -H "x-api-secret: your_api_secret_for_cron" https://my-crm-project.duckdns.org/api/cron/stock-alerts

# Financial alerts every morning at 10 AM
0 10 * * * curl -X GET -H "x-api-secret: your_api_secret_for_cron" https://my-crm-project.duckdns.org/api/cron/financial-alerts

# IndiaMART lead sync every 10 minutes
*/10 * * * * curl -X GET -H "x-api-secret: your_api_secret_for_cron" https://my-crm-project.duckdns.org/api/cron/indiamart-sync
```

## 4. Deployment Commands

```bash
# Build and start services
docker compose up -d --build

# View logs
docker compose logs -f app
```

If the AI calling UI reports "LiveKit not configured", confirm the VPS `.env` includes
`LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET`, then redeploy.

## 5. Local Client Demo via ngrok

For a temporary client-facing link to your local dev environment on Windows, run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\start-local-ngrok.ps1
```

This starts PostgreSQL if needed, launches `next dev`, and opens an ngrok tunnel to `http://localhost:3000`.
When you are done, stop both processes with:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\stop-local-ngrok.ps1
```

If you share the tunnel with clients, set `NEXT_PUBLIC_APP_URL` to the ngrok URL for any links the app generates outside the current browser session.

## 6. Prospects (lead finder) and Google Review QR

### Prospects scraper

The **Prospects** page queues Google Maps searches; the `scraper` service
(`./scraper`, Playwright + Chromium) runs them one at a time and posts results to
`/api/prospects/ingest` using `CRM_API_SECRET`.

```bash
docker compose up -d --build scraper   # first time / after scraper changes
docker compose logs -f scraper         # "[scraper] waiting for jobs ..." = online
```

- Needs Redis 5+ (compose uses Redis 7). BullMQ refuses older Redis.
- `CRM_API_SECRET` must be set in `.env` (shared with the AI agent).
- Limits: `PROSPECT_DAILY_SEARCH_LIMIT` (default 40 city searches / 24 h),
  `SCRAPER_DAILY_PLACE_LIMIT` (default 600 places / day). If Google shows a
  CAPTCHA the search is marked **blocked** and the scraper pauses for
  `SCRAPER_BLOCK_COOLDOWN_HOURS` (default 6). It never tries to solve CAPTCHAs.
- Google changes Maps markup occasionally. All selectors live in
  `scraper/maps.js` (`SELECTORS`); if results come back empty, update them there.
- Prospect leads use source **Prospecting** and are skipped by the "new lead"
  email automation, so cold contacts are only emailed from campaigns you send.

### Google Review QR

1. **Google Reviews** page → paste the Google Business Profile review link
   (Business Profile → *Ask for reviews* → copy link) or the Place ID, and a one-line
   description of the business.
2. Create a QR per spot (counter, delivery slip, salesperson) → **Print standee** / PNG.
3. Customers scan → `/review/<code>` (public), pick what they liked or write a few words, and AI
   puts only that into a draft → one tap copies it and opens the Google review box → they paste,
   choose stars and post from their own account.

Drafts use `GEMINI_API_KEY` / `GEMINI_MODEL` (use `gemini-3.5-flash-lite`; older
`gemini-2.5-flash` returns 404 for new keys). When Gemini is slow or
down a plain template draft is used. QR links use
`NEXT_PUBLIC_APP_URL`, so print them only after the public domain is set.

### Scheduled sales jobs

These run inside the `app` container on the `growth-jobs` BullMQ queue (Redis 5+). No crontab
entry is needed. Each one does nothing until it is switched on in the CRM.

| Job | When (IST) | Switch on |
| --- | --- | --- |
| Weekly Google Maps searches | 02:30 nightly, each search once a week | Prospects → *Repeat this search every week* |
| Tender Radar (GeM bids) | 07:30 and 15:30 | Tender Radar → *Check twice a day* |
| Review request after delivery | hourly, 10 am to 7 pm | Google Reviews → *Ask on WhatsApp after delivery* |

- **Weekly searches**: the first complete run is the baseline. Later runs open only places the CRM has
  never seen and alert managers. "First seen" is not proof that a school is new.
- **Tender Radar** reads GeM's public bid list. There is no official API: GeM may refuse servers outside
  India, drops many connections (requests are retried) and can change its page. The page shows the last
  error. Once a day it reads every open bid (5 to 20 minutes), in between only recent ones.
- **AI summary** on a bid needs `GEMINI_API_KEY`. The bid PDF is fetched from GeM, read by Gemini once and
  saved; *Read again* reads it afresh. The buyer's extra attachments are not read. Migration
  `20261230120000_tender_summary` adds the two columns that hold it.
- **Review requests** need an approved WhatsApp template whose body uses exactly `{{1}}` (name) and
  `{{2}}` (link). The page shows a text to copy. Only deliveries after switching on are asked.
  If the WhatsApp account or template has a problem, requests wait and the page says why.
- If the server was down at the scheduled time, missed searches and tender checks run a minute after it starts.
- `REVIEW_AI_DRAFTS_PER_HOUR` (default 120) caps AI review drafts per QR code.
- Set `DOMAIN` in `.env`: review links sent to customers are built from it.
- Check the logs: `docker compose logs app | grep "\[growth\]"`.

## 7. Quotation → Order → Bill

| Step | Where | What happens |
| --- | --- | --- |
| Create order | Quotations → *Create order* (also offered when set to Approved) | All lines, discount, charges and GST are copied; the quotation is locked; an advance can be recorded |
| Move the order | Orders → *Manage* | Confirmed → Processing → Shipped → Delivered; quotation orders take stock once, at Delivered |
| Bill it | Orders → *Manage* → *Create bill* | A held (draft) bill; fill HSN and finalize in Billing; advances move onto it |

- Counter orders (*New Offline Order*) still take stock when created. A bill raised from any order never moves stock.
- Bill an order from the order itself. A separate POS bill for the same goods takes them from stock again.
- Cancelling: a draft bill is cancelled first; an issued bill needs a full credit note; advances that are not on a
  bill are reversed in Daily Payments first.
- Not covered: part deliveries and reserving stock for open orders.
- Migration `20261228120000_sales_order_flow` adds the links and one line per existing order. It marks existing
  counter and Shopify orders as already taken from stock. Back up the database before deploying.
