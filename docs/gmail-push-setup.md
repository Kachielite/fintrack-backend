# Gmail push setup (instant sync)

Gmail push makes a bank email show up in Vela within seconds instead of at the
next scheduled poll. When it is not configured, everything still works through
the poll; it is just slower.

How it works: Gmail publishes "this mailbox changed" to a Google Cloud Pub/Sub
topic. Pub/Sub POSTs that to `POST /api/webhooks/gmail` with a signed Google
token. The message contains only the Gmail address and a history id, never email
content. The backend checks the token, then runs the normal tracked-sender sync
for that mailbox.

Use the **same Google Cloud project** as the Gmail OAuth client.

## 1. Create the topic and let Gmail publish to it

```bash
gcloud config set project YOUR_PROJECT_ID
gcloud services enable pubsub.googleapis.com
gcloud pubsub topics create gmail-push
gcloud pubsub topics add-iam-policy-binding gmail-push \
  --member=serviceAccount:gmail-api-push@system.gserviceaccount.com \
  --role=roles/pubsub.publisher
```

`gmail-api-push@system.gserviceaccount.com` is Gmail's own publisher account. If
your organization restricts sharing to outside domains, the last command fails
until an admin allows it for this topic.

## 2. Create the identity Pub/Sub signs pushes with

```bash
gcloud iam service-accounts create gmail-push-sender --display-name="Gmail push sender"
```

## 3. Create the push subscription

```bash
gcloud pubsub subscriptions create gmail-push-to-api \
  --topic=gmail-push \
  --push-endpoint=https://YOUR_API_HOST/api/webhooks/gmail \
  --push-auth-service-account=gmail-push-sender@YOUR_PROJECT_ID.iam.gserviceaccount.com \
  --push-auth-token-audience=https://YOUR_API_HOST/api/webhooks/gmail \
  --ack-deadline=10 \
  --message-retention-duration=1h \
  --expiration-period=never
```

If `gcloud` reports a permission error on `--push-auth-service-account`, grant
Pub/Sub's service agent the token creator role on that account (only needed on
older projects):

```bash
gcloud iam service-accounts add-iam-policy-binding \
  gmail-push-sender@YOUR_PROJECT_ID.iam.gserviceaccount.com \
  --member=serviceAccount:service-YOUR_PROJECT_NUMBER@gcp-sa-pubsub.iam.gserviceaccount.com \
  --role=roles/iam.serviceAccountTokenCreator
```

## 4. Backend environment variables

In production these are GitHub repository variables (Settings, Secrets and variables, Actions, Variables). The deploy workflow writes them into the server's `.env`.

| Variable | Value |
| --- | --- |
| `GMAIL_PUBSUB_TOPIC` | `projects/YOUR_PROJECT_ID/topics/gmail-push` |
| `GMAIL_PUSH_AUDIENCE` | `https://YOUR_API_HOST/api/webhooks/gmail` (exactly as in step 3) |
| `GMAIL_PUSH_SERVICE_ACCOUNT` | `gmail-push-sender@YOUR_PROJECT_ID.iam.gserviceaccount.com` |

With `GMAIL_PUBSUB_TOPIC` empty, push is off and the webhook answers 404. With
the topic set but either of the other two missing, every push is rejected (403)
and a warning is logged.

## 5. Deploy and check

About a minute after the server starts, it starts a watch for every active
connection without one (log line `[GmailPush] Watching connection N until ...`).
New connections get a watch as soon as they connect. Watches are renewed daily
at 03:40 server time, for any ending within two days (Gmail ends them after 7).

To test: send yourself an email from a tracked bank sender address, or wait for
a real alert. Expect `[GmailPush]` in the logs and a "₦X at Merchant" push on the
phone within a few seconds.

## Notes

- Pub/Sub pushes come from shared Google addresses, so the webhook is exempt
  from the per-IP rate limit. It is protected by the signed token instead.
- Every change to the mailbox (including emails that are not from banks)
  triggers a push. Bursts collapse into one sync per connection, and the sync
  only fetches mail from the user's tracked bank senders.
- The poll cron keeps running as a safety net for missed pushes.
