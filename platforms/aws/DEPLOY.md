# Deploying Fling on AWS

**Ask your agent:**

```text
Clone https://github.com/nearform/fling and follow platforms/aws/DEPLOY.md
to install Fling on my AWS account at fling.yourdomain.com.
Before you create or change anything, ask me for what you need
(the AWS region, the domain and its DNS, and the sign-in provider) and show me the plan.
When it is live, tell me the host our Claude admin must allow for Claude's code execution
(the guide's "Claude's sandbox" section).
```

Or follow the steps below yourself.

> **After it is live:** have your Claude admin add the Fling's host (for example
> `fling.yourdomain.com`) to **Additional allowed domains** for Claude's code execution, on
> claude.ai under **Organization settings → Capabilities**. Without it, Claude can't upload the
> files it makes and stops to ask for it. See [Claude's sandbox](#claudes-sandbox-allow-your-flings-host).

How Fling works on AWS, element by element: [docs/platforms/aws.md](../../docs/platforms/aws.md).

Fling runs serverless in your own AWS account (one region plus global CloudFront). The
infrastructure is a Terraform module in this repository, [`platforms/aws/infra`](infra), that you
call from your own Terraform; this repository's `deploy.yml` ships the code. One deployment is an
**instance**: its own domains, sign-in allowlist, name and look, all configuration, none of it in
the code.

The examples below use these placeholders; substitute your own:

| Placeholder | Example | What |
| --- | --- | --- |
| `$APP_DOMAIN` | `fling.example.test` | the app (UI + API) |
| `$SITES_DOMAIN` | `fling.example.test` | sites hang off it: `<name>.$SITES_DOMAIN` (may equal `$APP_DOMAIN`; must sit under the app's registrable domain) |
| `$AWS_REGION` | `eu-west-1` | |
| `$FUNCTION` | `example-production-fling-api` | the API's Lambda function (`<namespace>-<env>-<name>-api`) |
| `$TABLE` | `example-production-fling` | its DynamoDB table |
| `$SSM_PREFIX` | `/example/production/fling/` | its SSM parameters |
| `$GITHUB_REPO` | `your-org/fling` | the repository that deploys (this one, or a fork) |

```
$APP_DOMAIN       CloudFront ─┬─ /api/*, /auth/*, /healthz,
                              │  /mcp, /oauth/*, /.well-known/*,
                              │  /notifications/* (with mail)  → Lambda $FUNCTION (function URL)
                              └─ everything else          → S3 UI bucket (SPA)
*.$SITES_DOMAIN   CloudFront ── site router (CloudFront Function + KeyValueStore)
                              └─ S3 sites bucket
wss://…execute-api…/live  API Gateway WebSocket API ── Lambda $FUNCTION (live rooms)
DynamoDB $TABLE, SSM parameters $SSM_PREFIX*
```

| Who | Owns |
| --- | --- |
| Terraform ([`infra`](infra), from your root module) | Buckets, table, distributions, DNS, certificate, roles, the function's configuration and environment, which secrets exist |
| This repo, `deploy.yml` (on each release) | The Lambda code (with the instance values in `instance.json`), the UI files, `downloads/fling.mcpb` in the UI bucket, `_fling/404.html` and `_fling/review.html` in the sites bucket, the site router's code, and with site servers the server status function's |
| The API at runtime | Table items, KeyValueStore keys, site files under `sites/`, chunked MCP upload staging under `uploads/` |

## Infrastructure: the Terraform module

[`platforms/aws/infra`](infra) creates everything above in one module call. A minimal root module
is [`infra/examples/basic`](infra/examples/basic/main.tf); copy it into your own Terraform
repository and pin a release of this repository (or your fork):

```hcl
module "fling" {
  source = "git::https://github.com/<owner>/fling.git//platforms/aws/infra?ref=<tag>"

  providers = { aws = aws, aws.us_east_1 = aws.us_east_1 } # CloudFront certificates live in us-east-1

  namespace     = "example"       # example-production-fling-*, /example/production/fling/
  env           = "production"
  bucket_prefix = "example-test-" # S3 bucket names are global
  hostname      = "fling.example.test"
  zone_id       = data.aws_route53_zone.this.zone_id
  github        = { owner = "example-org", owner_id = "1000001", repo = "fling", repo_id = "2000002" }
  instance      = { ALLOWED_EMAIL_DOMAINS = "example.test", OIDC_ISSUER = "...", OIDC_CLIENT_ID = "..." }
}
```

It also creates the live rooms' API Gateway WebSocket API ([`live.tf`](infra/live.tf): routes
`$connect`, `$default` and `$disconnect` to the same function, stage `live`, and lets the function
post to its connections); the function gets its `wss://` URL as `LIVE_URL` (output `live_url`).
Connections are table items that expire after 2 hours, API Gateway's own limit.

With `mail` set ([`mail.tf`](infra/mail.tf); see [Email](#email)), it also lets the function's role
send with SES (`ses:SendEmail` on the identity, and on the configuration set when one is named,
only from `mail.from`), sets `MAIL_DRIVER=ses`, `MAIL_FROM`, `MAIL_FROM_NAME`, `MAIL_REPLY_TO` and
`SES_CONFIGURATION_SET` on the function, and adds an EventBridge Scheduler schedule
(`<namespace>-<env>-<name>-notify`, `rate(1 minute)`) that invokes the function with
`{"fling":"notify"}` through its own role, to drain the notifications' outbox. It also adds
`/notifications/*` (the emails' unsubscribe page) to the app distribution's API paths, whatever
`api_paths` is. Without `mail`, none of it exists and the plan is the same as without the input.
`MAIL_*` and `SES_*` come only from `mail`: the module refuses them in `environment` and
`instance`, and the build refuses them in `INSTANCE`.

Every instance also gets an EventBridge Scheduler schedule every 15 minutes
([`maintenance.tf`](infra/maintenance.tf); `<namespace>-<env>-<name>-maintain`,
`rate(15 minutes)`) that invokes the function with `{"fling":"maintain"}` through its own role.
Each run takes up to 4 minutes of the function's timeout. It deletes what nothing serves any
more: versions past `VERSION_RETENTION`, deploys staged and never finalized for a day, and
replaced rendered home pages of sites with Paths
([`maintenance.ts`](../../apps/api/src/maintenance.ts)). It works first on the sites queued for
it (as a version goes live, a deploy is staged or a home page is replaced), then sweeps every
site from where the last run stopped, unless `MAINTENANCE_SWEEP_ENABLED` is `off`. The log line
`maintenance lap` (`lapMs`) says how long a sweep of every site took.

Needs Terraform 1.11 or later (the generated secrets are write-only, never in state) and the AWS
provider 6.72 or later in 6.x (the site servers' network connector is a 6.72 resource; run
`terraform init -upgrade` once if your lock file holds an older one). Give it the provider twice: your region, and `us-east-1` as `aws.us_east_1`. Tag your
resources with the providers' `default_tags`.

| Input | Default | What |
| --- | --- | --- |
| `namespace` | (required) | Prefix of every name: `<namespace>-<env>-<name>-…`, and `/<namespace>/<env>/<name>/` for the log group and SSM |
| `env` | (required) | Environment, e.g. `production` |
| `name` | `fling` | The app's name in resource names |
| `bucket_prefix` | `""` | Prepended to the two bucket names (`…-ui`, `…-sites`), which must be globally unique |
| `hostname` | (required) | `$APP_DOMAIN`; sites are served on `*.<hostname>` (so here `$SITES_DOMAIN` = `$APP_DOMAIN`) |
| `zone_id` | (required) | Route 53 hosted zone for the two names (A/AAAA aliases) and the certificate's DNS validation |
| `github` | (required) | `{ owner, owner_id, repo, repo_id, environment = "production" }`: who may assume the deploy role. Ids are numeric (`gh api repos/<owner>/<repo> --jq '.owner.id, .id'`), so a renamed or re-created repository can't inherit trust |
| `github_oidc_provider_arn` | looked up | The account's IAM OIDC provider for `token.actions.githubusercontent.com` (one per account, so the module never creates it; create it once if you have none) |
| `instance` | `{}` | The [instance configuration](#instance-configuration), passed through as `INSTANCE` in the `deploy` output |
| `environment` | `{}` | Extra or overriding function environment variables. The module sets `APP_ENV=production`, `APP_ORIGIN`, `SITES_DOMAIN`, `SITE_SCHEME`, `SITE_COOKIE_DOMAIN`, and the drivers from `hostname`, `LIVE_URL` from the WebSocket stage, and always `TABLE_NAME`, `SITES_BUCKET`, `KVS_ARN`, `SSM_PREFIX` |
| `manual_secrets` | `["oidc-client-secret"]` | SSM parameters created as `unset`, for you to fill (see [Secrets](#secrets)). With a Google client, list `google-client-id` and `google-client-secret` too (and keep `oidc-client-secret` if you also set `OIDC_ISSUER`) |
| `generated_secrets` | `["session-secret", "site-hmac-key"]` | SSM parameters Terraform generates, never in state |
| `secrets_version` | `1` | Bump to regenerate the generated secrets and `origin-verify-secret` |
| `enable_data_migrations` | `true` | The [data migrations](#data-migrations) grants: `lambda:InvokeFunction` on the function for the deploy role, `dynamodb:Scan` on the table for the function's role |
| `lambda` | Node 24, 512 MB, 300 s | `{ runtime, memory_size, timeout }`. The timeout bounds the scheduled runs: maintenance takes up to 4 minutes of it, and each migration invoke runs until shortly before it. Requests through the app distribution are cut at CloudFront's 60 s origin timeout whatever it is. With `servers`, the timeout is at least 60 s |
| `api_paths` | `/api/*`, `/auth/*`, `/healthz`, `/mcp`, `/mcp/*`, `/oauth/*`, `/.well-known/*` | App paths routed to the function, uncached. With `mail`, `/notifications/*` is added |
| `price_class` | `PriceClass_100` | CloudFront price class (Europe and North America edges) |
| `log_retention_days` | `30` | The function's log retention |
| `error_page_path` | `/_fling/404.html` | The sites' error page in the sites bucket (deploy.yml writes it) |
| `mail` | `null` (no email) | Email notifications through an SES identity you already have: `{ from, from_name, reply_to, identity_arn, configuration_set_name, events_topic_arn }`. See [Email](#email) |
| `servers` | `{}` (off) | Site servers' infrastructure: `{ enabled = false, egress = "none", vpc_cidr = "10.240.0.0/16" }`. See [Site servers](#site-servers) |
| `paths_per_site` | `200` | The most live Paths (published, not archived) one site may have, from 1 to 1000: the function's `PATHS_PER_SITE_MAX`, over anything in `INSTANCE` (the module refuses it there and in `environment`). Each live Path is a key in the KeyValueStore's shared 5 MB. See [Route table size and format](#route-table-size-and-format) |
| `alarm_actions` | `[]` | ARNs (an SNS topic, say) the module's alarms notify: `RouteTableFull`, raised when maintenance logs `route table nearly full`. See [Route table size and format](#route-table-size-and-format) |

| Output | What |
| --- | --- |
| `deploy` | The [deploy config](#the-deploy-config-aws_deploy_config): set it as the repository variable `AWS_DEPLOY_CONFIG` |
| `url` | `https://<hostname>` |
| `manual_secrets` | The SSM parameters you fill by hand |
| `ssm_prefix`, `table_name`, `function_name`, `key_value_store_arn`, `log_group` | For operating it (migrations, rehearsals, logs) |
| `notify_schedule` | The EventBridge Scheduler schedule that drains notifications every minute; `null` without `mail` |

Everything the remote MCP connector needs is part of it: DynamoDB TTL on `ttl`, the function's
access to `sites/*` and `uploads/*`, a lifecycle rule expiring `uploads/` after a day, and the app
distribution forwarding `POST` bodies and every viewer header but `Host` to the function.

**First apply.** Creating a public function URL can make AWS add the `FunctionURLAllowPublicAccess`
permission itself, and the apply then fails on the module's own copy ("The statement id
(FunctionURLAllowPublicAccess) provided already exists"). If it does, adopt it with the `import`
block commented out in the example, and apply again.

**Upgrading.** Bump the `ref` to a newer tag and read the plan. A release that changes the
infrastructure says so; most releases change only the code, which needs no apply.

**Adopting it from an existing stack.** The module's resource addresses are those of the module it
grew out of, so a stack that ran that module under the same `module` name switches with a plan of
"No changes" (keep `enable_data_migrations = false` for that first plan if the old module lacked
the grants, then turn it on). If your own resources sit at other addresses, add `moved` blocks
(`from` your address, `to` `module.<name>.<address>`) until the plan shows no replacements.

## The deploy config (AWS_DEPLOY_CONFIG)

`deploy.yml` needs one repository variable, `AWS_DEPLOY_CONFIG`: a JSON object, the module's
`deploy` output. Nothing in it is secret.

| Key | From | What |
| --- | --- | --- |
| `AWS_REGION` | the provider | Where the function, table and buckets are |
| `AWS_DEPLOY_ROLE_ARN` | `aws_iam_role.deploy` | Assumed over GitHub OIDC by the deploy job |
| `LAMBDA_FUNCTION` | `aws_lambda_function.api` | Updated with `lambda.zip`, invoked for migrations |
| `UI_BUCKET`, `SITES_BUCKET` | the buckets | The UI is synced to the first; the error page goes in the second |
| `SITE_ROUTER_FUNCTION` | `aws_cloudfront_function.site_router` | Updated and published with `edge/dist/site-router.js` (built by `edge/build.mjs`) |
| `SERVER_STATUS_FUNCTION` | `aws_cloudfront_function.server_status` | With `servers.enabled` only: updated and published with `edge/dist/server-status.js`, before the API |
| `APP_DISTRIBUTION_ID`, `SITES_DISTRIBUTION_ID` | the distributions | Invalidated after a deploy |
| `APP_ORIGIN` | `https://<hostname>` | What `/.well-known/fling` must answer with after a deploy, and the Claude Desktop extension's default server |
| `INSTANCE` | `var.instance` | The [instance configuration](#instance-configuration), written into `lambda.zip` as `instance.json`. Must have `ALLOWED_EMAIL_DOMAINS` or `ALLOWED_EMAILS` |

## Instance configuration

Everything that makes an instance *this* instance is configuration. The API publishes it at
`GET https://$APP_DOMAIN/.well-known/fling` (public, cached 5 minutes, CORS `*`); the CLI
(`fling login <url>`), the MCP servers and the web UI read it, so the published CLI, the Claude
plugin and the built UI work with any instance.

Values reach the function two ways, and the function's own environment wins:

1. **The function's environment**, from the module (the deployment plumbing: `APP_ORIGIN`,
   `SITES_DOMAIN`, `SITE_COOKIE_DOMAIN`, `TABLE_NAME`, `SITES_BUCKET`, `KVS_ARN`, `SSM_PREFIX`,
   `LIVE_URL`, `APP_ENV=production`; anything in its `environment` input).
2. **`instance.json` in `lambda.zip`**, written at deploy time from the `INSTANCE` object in
   `AWS_DEPLOY_CONFIG` (the module's `instance` input). Use it for the instance's identity: changing
   it needs a deploy, not an apply.

| Key | Required | What |
| --- | --- | --- |
| `ALLOWED_EMAIL_DOMAINS` | **yes**, unless `ALLOWED_EMAILS` is set (production refuses to start with neither; the deploy checks `INSTANCE` has one) | Comma-separated email domains that may sign in, e.g. `example.test`. A verified email whose domain matches one is admitted (and Google's `hd` claim, when present, must match its domain). |
| `ALLOWED_EMAILS` | **yes**, unless `ALLOWED_EMAIL_DOMAINS` is set | Comma-separated email addresses that may sign in whatever their domain, e.g. `you@gmail.com` for a personal instance. Each must still be verified. The addresses are never published: the public metadata only says there are invited accounts. With it set, Google's sign-in page gets no `hd` hint. |
| `ADMIN_EMAILS` | no (none) | Comma-separated email addresses of the instance's admins, who get **Admin** in the web UI: every user, and impersonation (acting as a user for up to 60 minutes, from a browser session only, audited); the mail page; and the instance's settings. Admins sign in like anyone else, so each must be admitted by `ALLOWED_EMAILS` or `ALLOWED_EMAIL_DOMAINS` (the function refuses to start otherwise); they get no other rights over anyone's sites. Checked on every request; never published. |
| `OAUTH_REDIRECT_ALLOWLIST` | no (Claude, ChatGPT, Cursor, Gemini and loopback) | Comma-separated redirect URIs the remote MCP connector's sign-in may send people back to: exact URLs; a prefix ending in `*`, which allows any last path segment of letters, digits, `_`, `.` and `-` after it (for clients whose redirect names the user); and `loopback` for any `http://localhost` port. The default lets Claude (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`), ChatGPT (`https://chatgpt.com/connector_platform_oauth_redirect`), Cursor's web agents (`https://www.cursor.com/agents/mcp/oauth/callback`), the Gemini app (`/r/*` and `/a/*` on each of Google's relays, `https://oauth-redirect.googleusercontent.com`, `https://oauth-redirect-sandbox.googleusercontent.com` and `https://oauth-redirect-test.googleusercontent.com`: it registers all six at once) and desktop clients on loopback (Claude Code, Cursor, Gemini CLI, Codex, VS Code) connect. Setting it replaces the default, so list those too to keep them. |
| `MCP_AUTHORIZATION_SERVER` | no | An outside OAuth authorization server (https, its issuer URL) for the remote MCP server, such as an organisation's single sign-on for AI assistants. Its protected-resource metadata names that server, so new connections sign in there; `/mcp` accepts its access tokens (JWT `typ: at+jwt`, ES256 or RS256, keys from its RFC 8414 `jwks_uri`) when `iss` is the server, `aud` is `<APP_ORIGIN>/mcp` and `email` names someone with standing here, with `email_verified: true` (a token without the claim counts only with `OIDC_ASSUME_EMAIL_VERIFIED=true`, as a sign-in does). Connections made with this instance's own server keep working. |
| `OIDC_ISSUER` | **yes**, with the next one, unless the instance has a [Google client](#a-google-client) (see [Sign-in](#sign-in-openid-connect)) | The OpenID Connect issuer, exactly as its tokens' `iss`, e.g. `https://accounts.google.com`. Must be `https`. |
| `OIDC_CLIENT_ID` | with `OIDC_ISSUER` | The client (application) id registered with the issuer. Its secret is the SSM parameter `oidc-client-secret`. |
| `OIDC_DISPLAY_NAME` | no (derived: Google, Microsoft, Okta, Auth0, else "Single sign-on") | What the `OIDC_ISSUER` button says: "Sign in with …". |
| `OIDC_SCOPES` | no (`openid email profile`) | Space- or comma-separated scopes for `OIDC_ISSUER`; must include `openid` and give an `email` claim. |
| `OIDC_ASSUME_EMAIL_VERIFIED` | no (`false`) | `true` treats an ID token from `OIDC_ISSUER`, and an access token from `MCP_AUTHORIZATION_SERVER`, *without* `email_verified` as verified. See [Sign-in](#sign-in-openid-connect). |
| `API_KEY_IDLE_DAYS` | no (`90`) | An API key (`fling login`, `FLING_API_KEY`) unused for this many days, 1 to 3650, stops working; one in use never does. A key never used counts from when it was made. |
| `SUGGESTIONS` | no (on) | `false` turns suggested edits on html sites off: owners can no longer let people suggest edits to a site's pages on the review page. They are part of review, so they need comments on too (`COMMENTS`); with both, the instance advertises the `suggestEdits` capability. Suggestions are kept in the instance's table (the DocLog), so no platform needs anything more. |
| `LIVE` | no (on) | `false` turns review mode's live rooms off (who else is looking, their pointers, comments appearing without a refresh) and pages watching their site data (`siteRealtime`). They also need `LIVE_URL`; review mode's rooms need comments on too. |
| `LIVE_URL` | set by the platform | Where review pages open the live room's WebSocket, a `wss://` URL. The module sets it to the WebSocket API's stage (`live_url` output; [live.tf](infra/live.tf)); on Cloudflare the deploy sets `wss://<app host>/api/live`. Advertised only as the `live` capability, never published itself. |
| `MAIL_DRIVER` | no (none: no email) | Which mailer sends notification emails: `ses` (AWS) or `cloudflare` (Cloudflare), set by the platform from its mail settings, or `smtp` (any provider or relay that takes SMTP, on the platforms that run the Node host: `SMTP_*` below). `file` (local dev, `.fling-dev/mail/`) and `memory` (tests, the e2e) are refused in production. With it, the `notifications` and `email` capabilities are on. |
| `MAIL_FROM` | with `MAIL_DRIVER` | The sender address, e.g. `fling@mail.example.test`, on a domain the provider may send from. In production its domain may not be the sites domain, nor a subdomain of it a site could hold: send from `mail.<sites domain>` or another domain. Never published. |
| `MAIL_FROM_NAME` | no (`INSTANCE_NAME`) | The sender's display name, one line. |
| `MAIL_REPLY_TO` | no (none) | The operator's address replies go to, on every email (never the person who acted). Never published. |
| `SES_CONFIGURATION_SET` | no (the identity's default) | AWS: the SES configuration set each send names. |
| `SMTP_HOST` | with `MAIL_DRIVER=smtp` | The SMTP server, e.g. your provider's `smtp.<provider>` host or a relay of your own. |
| `SMTP_PORT` | no (465 with `tls`, else 587) | Its port. |
| `SMTP_SECURITY` | no (`tls` on port 465, else `starttls`) | `tls` connects over TLS; `starttls` refuses a server that won't upgrade the connection; `none` (a local relay, development only) is refused in production. |
| `SMTP_USER` | no (none: no authentication) | The user name to authenticate as; its password is the `SMTP_PASSWORD` secret. |
| `INVITES` | no (`off`) | `on` turns on outside invitations: people the email policy doesn't admit can be invited, and sign in with an emailed link. Needs email (`MAIL_DRIVER`): the function refuses to start with it on and no mail. See [Outside invitations](#outside-invitations). |
| `INVITES_PER_DAY` | no (`20`) | How many new outside addresses one person may invite a day, a positive whole number. |
| `WEBHOOKS` | no (`off`) | `on` lets a site's owners add webhooks: URLs Fling POSTs a signed message to when something happens on the site (a form response, a suggested edit, a publish, a comment). Needs `SITE_SECRETS_KEY`, which seals their signing secrets, and the one-minute tick, which delivers them: set by the module's `webhooks` input ([Webhooks](#webhooks)), which `environment` and `instance` may not set. |
| `WEBHOOKS_ALLOW_PRIVATE` | no (`off`) | `on` lets webhooks call `http://` URLs and private, loopback and link-local addresses: for local runtimes and the e2e, whose receivers run on the same machine. Ignored in production; the module refuses it. |
| `EMBED_ORIGINS` | no (none) | Other apps that may show this instance's sites and review pages in a frame, signed in as their user: comma-separated origins (`https://chat.example.test`; no path, no wildcard). The app must be connected to Fling by that user. Advertised as the `embed` capability. On AWS, set it in the module's `instance` (or `environment`) and apply as well as deploy: CloudFront's headers let those origins frame `/embed/review/*`, and nothing else of the app. See [Embedding](#embedding). |
| `VERSION_RETENTION` | no (`0`) | How many complete versions of each site and each Path to keep besides the current one, a whole number from 0 to 10000. `0` keeps every version. Above it, maintenance marks older versions and deletes their files at least an hour later; a version published again or rolled back to in that hour is kept. |
| `MAINTENANCE_SWEEP_ENABLED` | no (on) | Maintenance works on the sites queued for it, then sweeps every site in turn, a little each run. `off` maintains only queued sites, for the least background work: sites from before the queue, and every site after a change to `VERSION_RETENTION`, then wait until something queues them (a publish, a rollback). |
| `SITE_VIEW_COUNTS` | no (on) | Sites' view counts. On, every HTML page of a version that goes live gets a copy with the view beacon, a small script that tells the site's own host once per page load (`POST /_fling-seen`), and the views it reports are counted, per site, in a site's metrics, beside its pushes. Advertised as the `viewCounts` capability. On, an admin turns view counting on or off for every site in Admin → Usage. `off` is the operator's hard off: it makes no new copies, stops serving the ones there are at each site's next route write, counts nothing and removes the admins' switch; pushes are still counted. AWS: the sites distribution's `/_fling-seen` behaviour (the module's `edge.tf`) carries the beacon to the API. |
| `ARCHIVE_INACTIVE_DAYS` | no (`0`) | The [archive policy](#archive-policy): a published site nobody has viewed or published for this many days (0 to 3650; its creation and its last unarchive count too) is archived, after its owners are told `ARCHIVE_WARN_DAYS` before. `0` is off; above 0 it is advertised as the `archivePolicy` capability (the Keep flag, the site page's "Will be archived on …"). It starts in dry run (Admin → Archive policy shows what it would do, and it does nothing) until an admin turns it live there. It is paused while views aren't counted (`SITE_VIEW_COUNTS=off`, or view counting off on Admin → Usage), and until they have been counted for this many days without a break. |
| `ARCHIVE_WARN_DAYS` | no (`7`) | How many days (0 to 3650) before the archive policy archives or deletes a site its owners are told: by email (`site.archive_due`, `site.delete_due`) where the instance sends it, and on the site page. While `ARCHIVE_INACTIVE_DAYS` is on it must be at least 1 and less than it, and less than `DELETE_ARCHIVED_DAYS` while that is on, or the API refuses to start. |
| `DELETE_ARCHIVED_DAYS` | no (`0`) | Delete a site the archive policy archived this many days (0 to 3650) after it did, warned the same way; never one an owner or admin archived. Set without `ARCHIVE_INACTIVE_DAYS`, the API refuses to start. Without email (no mail driver) the policy archives but never deletes. The delete is soft unless `SITE_DELETE=hard`. |
| `PURGE_DELETED_DAYS` | no (`0`) | Delete for good what a soft delete kept, this many days (0 to 3650) after the delete, whoever deleted it: what Admin → Deleted's "Delete for good" does, with its checks (never a site or Path live again or being restored), audited as `archive-policy`. The oldest first, at most 25 a maintenance run, without notice. Only while the policy is live, and also while it is paused. Never a site that was marked Keep when it was deleted. It works without `ARCHIVE_INACTIVE_DAYS`, but then there is no Keep flag. |
| `SITE_DELETE` | no (`soft`) | What deleting a site or a Path does. `soft` takes it down and frees its name, but keeps its files in the sites bucket with a recovery file beside them (`sites/<id>/deleted.json`) and a deleted-site record, so an admin can restore it from Admin → Deleted; advertised as the `recoverableDeletes` capability. The files stay until an admin deletes them for good there, or the [archive policy](#archive-policy) purges them (`PURGE_DELETED_DAYS`). `hard` deletes the files too, and nothing can be recovered. Any other value stops the API starting. Changing it affects later deletes only: what was kept can still be restored. See [Deleted sites](#deleted-sites). |
| `PATHS_PER_SITE_MAX` | no (`1000`; AWS: `200`) | The most live Paths (published, not archived) one site may have, from 1 to 1000. Publishing to a new Path, and bringing back an archived one, are refused with `too_large` once a site has that many; archived Paths don't count. A site can keep at most 1000 Paths in all, archived ones included. Published as `limits.pathsPerSite` in the metadata, which the CLI, the MCP servers and the Guide state. Lowering it stops sites that have more from adding any, and takes none away. AWS: the module sets it from `paths_per_site` (default 200), over anything in `INSTANCE`. |
| `SERVERS` | no (`off`) | Who may publish a site server (`_fling/server.mjs`, run for the site's `/api/*`): `off`, `admins`, `members` (everyone but guests), or `groups:<slug>,<slug>` (members of those groups; only an admin can make or delete a group with one of those slugs, and one that already exists keeps working). Anything but `off` turns on the `servers` capability, and needs a platform that runs servers. AWS: needs the module's `servers.enabled`; the function refuses to start without it. |
| `SERVERS_EGRESS` | no (`none`) | What a site server may reach: `none` (nothing outside its platform) or `open` (the internet; the `serversEgress` capability). AWS: the module sets it from `servers.egress`, over anything in `INSTANCE`. |
| `SERVERS_MAX_SITES` | no (`50`) | The most sites that may have a server at once; one more is refused with `too_many_servers`. |
| `SERVER_TIMEOUT_SECONDS` | no (`30`) | The wall-time limit of one request to a site server, a stream included, from 1 to 900. An admin may raise it for one site. AWS: at most 120 (how long CloudFront waits on an origin); a higher value runs as 120, and an admin's raise past it is refused with `limit_too_high`. |
| `SERVER_CPU_MS` | no (`1000`) | CPU time one request may use. Cloudflare only (the Worker Loader's `cpuMs`); AWS has no equivalent. An admin may raise it for one site. |
| `SERVER_RPS` | no (`100`) | Requests per second one site's server is given before it is throttled. An admin may raise it for one site. AWS: rounded up to a step Lambda takes (100 to 1000 by 100, then by 1000, at most 10000). |
| `SERVER_ENVIRONMENTS` | no (`2`) | How many copies of one site's server may run at once. AWS only (the `live` endpoint's `maxEnvironments`); Cloudflare has no equivalent. An admin may raise it for one site. AWS: at least 2, and `SERVERS_MAX_SITES` × this × 2 vCPU must fit the account's quota (see [Site servers](#site-servers)). |
| `SERVER_BODY_BYTES` | no (`10485760`) | The largest request body a site server is sent. An admin may raise it for one site. |
| `SITE_DATA_BYTES` | no (`104857600`) | The most bytes of site data one site's server may keep. An admin may raise it for one site. |
| `SITE_FILES_BYTES` | no (`1073741824`) | The most bytes of site files one site's server may keep, counting uploads in flight. An admin may raise it for one site. |
| `SITE_FILE_BYTES` | no (`26214400`) | The largest site file. An admin may raise it for one site. |
| `SITE_DATA_KEY` | with servers and egress `open` (Terraform generates it) | A secret, never in `INSTANCE`: at least 32 characters, read from SSM (`site-data-key`, [Secrets](#secrets)). It signs each site server's token for its site data and files. Without it, or with egress `none`, `siteData` and `siteFiles` are off. Cloudflare doesn't use it: its servers reach their data through a binding. |
| `SITE_WATCHERS` | no (`100`) | The most sockets that may watch one site's data at once (change pings, the `siteRealtime` capability); one more is refused. Counted exactly on Cloudflare, AWS and Azure; on the Node host, per process. |
| `INSTANCE_NAME` | no (`Fling`) | The name the UI, the CLI and the MCP descriptions show. |
| `SITE_DEFAULT_ACCESS` | no (`only_me`) | Who can open a new site whose first deploy names no access level: `only_me` (its owner alone) or `members` (everyone signed in). Published as `defaultAccess` in the metadata, so the CLI, the MCP servers and the web say who a new site is open to. It applies to sites created after the deploy that sets it; existing sites keep their access. |
| `INSTALL_COMMAND` | no (`npm install -g` + the CLI package) | How the Get started page tells people to install the CLI. |
| `BRAND_PRIMARY` | no | Hex colour behind primary buttons and active states, e.g. `#4f46e5`. |
| `BRAND_PRIMARY_CONTENT` | no | Hex colour of text on `BRAND_PRIMARY`. |
| `BRAND_ACCENT` | no | Hex colour of links and focus rings. |
| `BRAND_INK` | no | Hex colour of text and the dark chrome; the UI derives its greys and dark theme from it. |
| `BRAND_HIGHLIGHT` | no | Hex colour used decoratively (the animated thread, the sign-in wash). |
| `BRAND_LOGO_URL` | no | Logo mark shown before the name: an `https:` URL or a `data:image/…` URI (an SVG data URI keeps it self-contained). |
| `BRAND_LOGO_DARK_URL` | no | The same for the dark theme (defaults to `BRAND_LOGO_URL`). |
| `BRAND_FAVICON_URL` | no | Favicon, `https:` or `data:image/…`. |

Admins see every key here, the value the instance runs with and whether it was set or is the
default, at **Admin → Settings** in the web UI, with the [secrets](#secrets) by name only (set or
not, never their values). The page is read only: change a value here and redeploy.

Without any `BRAND_*` value the UI uses its neutral default theme. The UI applies the brand at
runtime, so one build serves every instance; it caches the last brand in the browser so later visits
don't flash the default. Logos and fonts are never part of this repository: host the files wherever
you like (your own site or CDN), or inline small SVGs as `data:` URIs in the config.

Example `INSTANCE` object:

```json
{
  "ALLOWED_EMAIL_DOMAINS": "example.test",
  "OIDC_ISSUER": "https://accounts.google.com",
  "OIDC_CLIENT_ID": "1234-abcd.apps.googleusercontent.com",
  "INSTANCE_NAME": "Example Fling",
  "BRAND_PRIMARY": "#00e5a4",
  "BRAND_PRIMARY_CONTENT": "#000e38",
  "BRAND_ACCENT": "#166bff",
  "BRAND_INK": "#000e38",
  "BRAND_HIGHLIGHT": "#8950ff",
  "BRAND_LOGO_URL": "https://assets.example.test/fling/logo.svg"
}
```

## Sign-in (OpenID Connect)

An instance signs people in with OpenID Connect, through one or both of two providers:

- **`OIDC_ISSUER`**: any OpenID Connect issuer, on the redirect URI
  `https://$APP_DOMAIN/auth/callback`;
- **a Google client**: a Google OAuth client from the SSM parameters `google-client-id` and
  `google-client-secret`, read as the issuer `https://accounts.google.com` on the redirect URI
  `https://$APP_DOMAIN/auth/google/callback`.

With one, the login page has one button and `/auth/login` goes straight to its issuer. With both
(see [Two providers](#two-providers)), it has a button for each, Google first. Either way it is the
authorization code flow with PKCE, `state` and `nonce`, endpoints from the issuer's discovery
document (`<issuer>/.well-known/openid-configuration`), and an ID token whose signature (the
issuer's JWKS; rotated keys are picked up), issuer, audience, expiry and nonce are checked. Then the
email policy, the same for both: the ID token's `email` must be verified (`email_verified: true`)
and either listed in `ALLOWED_EMAILS` or on a domain in `ALLOWED_EMAIL_DOMAINS`. People are known by
email, so someone who signs in with each provider is one user with the same sites.

### An OpenID Connect issuer

On the provider, register a confidential **web** client with:

- the redirect URI `https://$APP_DOMAIN/auth/callback` (a separate dev client can allow
  `http://fling.lvh.me:47100/auth/callback` to try it locally),
- the scopes `openid email profile`,
- its client secret stored as `${SSM_PREFIX}oidc-client-secret` (SecureString).

Then set `OIDC_ISSUER` and `OIDC_CLIENT_ID` in `INSTANCE`, and `OIDC_DISPLAY_NAME` for what its
button says. Examples (`example.test` stands for your domain):

| Provider | `OIDC_ISSUER` | Notes |
| --- | --- | --- |
| Google | `https://accounts.google.com` | Google Cloud console, APIs & Services, Credentials, an OAuth client of type Web application. An Internal consent screen limits it to your Workspace. With one allowed domain, sign-in hints it (`hd`). |
| Microsoft Entra ID | `https://login.microsoftonline.com/<tenant id>/v2.0` | App registrations, a Web platform with the redirect URI, a client secret, and the optional `email` claim on the ID token. Use your tenant's issuer, never `common` or `organizations`. Entra sends no `email_verified`: set `OIDC_ASSUME_EMAIL_VERIFIED=true` only if your tenant's admins control every account's email. |
| Okta | `https://example-test.okta.com` (or `…/oauth2/default` for a custom authorization server) | An OIDC Web Application with the sign-in redirect URI; assign the people who may use it. |
| Auth0 | `https://example-test.eu.auth0.com/` (with the trailing slash, as Auth0's `iss` has it) | A Regular Web Application with the callback URL. |
| Amazon Cognito | `https://cognito-idp.<region>.amazonaws.com/<user pool id>` | An app client with a client secret, the callback URL, the authorization code grant and the scopes `openid email profile`. The pool must set `email_verified` for the people it lets in. A Lambda trigger that turns someone away fails the token exchange (`UserLambdaValidationException`), and Fling's login page then says they don't have access. Fling signs out locally; it never calls the pool's logout. |

**Why `email_verified` is required.** Fling knows people by email, so an unverified address could
claim someone else's sites. An ID token with `email_verified: false` is always refused. One with
no `email_verified` at all is refused too, unless `OIDC_ASSUME_EMAIL_VERIFIED=true` says this
issuer only hands out addresses its admins control (a single-tenant Entra ID, for example). It
applies to `OIDC_ISSUER` only: Google always says.

### A Google client

A Google OAuth client of type Web application (Google Cloud console, APIs & Services, Credentials)
that allows the redirect URI `https://$APP_DOMAIN/auth/google/callback`. Put its id and secret in
SSM, and list both in the module's `manual_secrets`:

```bash
aws ssm put-parameter --region "$AWS_REGION" --overwrite --type SecureString \
  --name "${SSM_PREFIX}google-client-id" --value "file://google-client-id.txt"
aws ssm put-parameter --region "$AWS_REGION" --overwrite --type SecureString \
  --name "${SSM_PREFIX}google-client-secret" --value "file://google-client-secret.txt"
```

It asks for `openid email profile`, asks Google to show the account picker, and with one allowed
domain hints it (`hd`). `OIDC_*` settings don't apply to it. `/auth/google` starts its sign-in.
Setting `OIDC_ISSUER=https://accounts.google.com` makes Google the `OIDC_ISSUER` provider instead,
on `/auth/callback`; the Google client is then not offered as well.

### Two providers

Set up both: the Google client, and `OIDC_ISSUER` with its client. For example, Google for most
people beside a company's own issuer (`example.test` stands for your domain):

```hcl
  manual_secrets = ["google-client-id", "google-client-secret", "oidc-client-secret"]

  instance = {
    ALLOWED_EMAIL_DOMAINS = "example.test"
    OIDC_ISSUER           = "https://sso.example.test"
    OIDC_CLIENT_ID        = "fling"
    OIDC_DISPLAY_NAME     = "Example SSO"
    # ...
  }
```

Each provider keeps its own redirect URI, so neither client changes: Google's allows
`/auth/google/callback` and the issuer's `/auth/callback`. A sign-in started with one provider is
finished only on that provider's callback. `/.well-known/fling` lists both (`auth.providers`), and
the login page shows a button for each. Anything that sends someone to sign in without choosing (a
private site, `fling login`, the MCP connector) lands on the login page to choose, then goes on to
where it was going. To add an issuer to an instance that signs in with Google: apply with
`oidc-client-secret` added to `manual_secrets`, fill it, then set the `OIDC_*` values in `INSTANCE`
and deploy. To drop one, remove its settings (and its SSM parameters) and deploy.

**Restricted sites.** A private site with an audience is let in by a site pass, not the
`fling_site` cookie: the API checks the audience at sign-in, then the site router sets a host-only
`fling_pass` cookie (signed with the same key, good for 5 minutes) at `/_fling-pass` on the site's
host. That path is outside `_fling/*`, so the site router handles it. Someone the audience refuses
gets the same cookie saying so, for 10 seconds, and sees the 404 page at the address they asked for.
Taking someone out of an audience, or out of a group it names, shuts them out within 5 minutes;
adding someone lets them in within 10 seconds; nothing else needs configuring.

## One-time setup

1. **Infrastructure.** Call the module from your Terraform (see
   [Infrastructure](#infrastructure-the-terraform-module)) and apply. The account needs GitHub's
   OIDC provider (`token.actions.githubusercontent.com`, audience `sts.amazonaws.com`) once; the
   deploy role trusts it for `$GITHUB_REPO`'s `production` environment only. Until the first deploy
   the API answers 503.

2. **Sign-in client.** Register a web client with your OpenID Connect provider (see
   [Sign-in](#sign-in-openid-connect)) and store its secret in the SSM SecureString parameter
   `${SSM_PREFIX}oidc-client-secret` (the module created it as `unset`). For a
   [Google client](#a-google-client), or both, see there:

   ```bash
   aws ssm put-parameter --region "$AWS_REGION" --overwrite --type SecureString \
     --name "${SSM_PREFIX}oidc-client-secret" --value "file://client-secret.txt"
   ```

   The other secrets (`session-secret`, `site-hmac-key`,
   `origin-verify-secret`) are generated by Terraform.

3. **Redirect URI.** On that client, allow `https://$APP_DOMAIN/auth/callback`, and put
   `OIDC_ISSUER` and `OIDC_CLIENT_ID` in the `INSTANCE` object (next step).

4. **GitHub environment and config.** In the repository, create the environment `production`
   (Settings, Environments; deployment branches: `main` only). Then set the
   [deploy config](#the-deploy-config-aws_deploy_config) from the module's `deploy` output (with
   `INSTANCE` from its `instance` input):

   ```bash
   terraform output -json deploy | jq -c . | gh variable set AWS_DEPLOY_CONFIG -R "$GITHUB_REPO"
   ```

   If you keep the instance values out of Terraform (`instance` unset), add them here instead:
   `terraform output -json deploy | jq -c --argjson i "$(cat instance.json)" '. + {INSTANCE: $i}'`.
   Set it again whenever the output changes.

5. **npm trusted publishing (no token)**, only for the repository that publishes the CLI. Publish
   the very first version by hand (`npm login`, then `npm publish <tarball> --access public` from a
   `pnpm pack` of `apps/cli`). Then on npmjs.com open the package, go to **Settings → Trusted
   publishing**, add GitHub Actions with the repository's organization and name and the workflow
   `release-cli.yml`, and finally set **Publishing access → Require two-factor authentication and
   disallow tokens**. Every dependency is public, so installs need no token either.

6. **First deploy.** Run the Deploy workflow by hand from `main` with the latest release tag as
   `ref` (e.g. `v0.7.0`); after that each release deploys itself. Until then the API answers 503,
   the UI bucket is empty and the site router passes requests straight through.

7. **Why Fling? (optional).** Signed in as an admin, publish the repository's `why/` page as a public
   site: `fling deploy why --name why-fling --access public`. Once it is live, the Get started page
   links to it (`GET /api/why`).

8. **Link previews in Slack (optional).** To give a site's link a rich preview in your Slack
   workspace, set up a Slack app: see [Link previews in Slack](#link-previews-in-slack).

## How a deploy ships

Merging to `main` deploys nothing: a release does ([Releasing](../../docs/development.md#releasing)).
Pushing a `v<version>` tag runs the Release workflow (`release-cli.yml`: checks, `pnpm gate`, the
CLI to npm, the GitHub Release). When it succeeds, `deploy.yml` builds the tagged commit and, with
the deploy role over OIDC:

1. Uploads `platforms/aws/dist/lambda.zip` (the `apps/api` core bundled with the AWS adapters by
   `pnpm --filter @fling/platform-aws build`, with `INSTANCE` written into it as `instance.json`) to
   the function and waits until it is live.
   Then runs the pending [data migrations](#data-migrations): it invokes the function with
   `{"fling":"migrate"}` until the report says `done`. A failing migration stops the deploy here
   (the API keeps working); missing permissions only warn. Then `/.well-known/fling`
   on `APP_ORIGIN` must answer from the new code for this instance, with the release being deployed
   as `release`, before the UI is touched.
2. Syncs `apps/web/dist` to the UI bucket: `assets/` first (hashed, cached for a year, never deleted,
   so open tabs keep working), then the other files, then `index.html` (`no-cache`) last.
   It also uploads the Claude Desktop extension, built by `pnpm --filter ./apps/cli build:mcpb`
   with `FLING_MCPB_SERVER_URL=APP_ORIGIN` (the extension adds this Fling to the ones it knows when
   it starts; it is the same extension whichever Fling serves it), to `downloads/fling.mcpb`:
   `application/octet-stream`, served as an attachment, 5-minute cache. The UI sync excludes
   `downloads/*` so it doesn't delete the extension. The file has an extension, so the SPA function
   leaves it alone and it is served at `https://$APP_DOMAIN/downloads/fling.mcpb`.
3. Fills `__APP_ORIGIN__` in `apps/web/dist-404/404.html` and uploads it to
   `s3://<sites bucket>/_fling/404.html`. The sites distribution answers every S3 403 or 404 with it,
   as a 404; the page links home and brands itself from the app's `/.well-known/fling`. It does the
   same for the review shell (`apps/web/dist-review/review-shell.html` → `_fling/review.html`,
   `no-cache`), the page review mode frames on each site's own origin. The sites distribution's
   `_fling/*` behaviour serves both from the bucket without the site router and without a response
   headers policy, so nothing stops the app from framing the shell. Last, it uploads
   `apps/web/sites-robots.txt` to `_fling/robots.txt` (`text/plain`, 5-minute cache): the site
   router rewrites `/robots.txt` on every sites host to it (see
   [Indexing and share-link referrers](#indexing-and-share-link-referrers)).
4. Builds the site router (`edge/dist/site-router.js`: the shared routing decision,
   `packages/shared/src/site-routing.ts`, in a CloudFront Function shell, minified; the readable
   bundle beside it, `site-router.readable.js`, is the one to read its errors against), fills its
   `__APP_ORIGIN__` and `__SITE_SCHEME__`, updates the CloudFront Function (keeping its KeyValueStore association) and publishes it to LIVE.
5. Invalidates `/index.html` on the app distribution and `/_fling/*` on the sites distribution.

With site servers (`SERVER_STATUS_FUNCTION` in the config), before step 1 it updates the server
status function with `edge/dist/server-status.js`, runs it in CloudFront on a server's 404 (it must
come out as 404) and publishes it. It changes nothing but a stand-in answer, so it goes first.

Site content is never touched by a deploy. Terraform ignores the code, so a plan after a deploy
reads "No changes".

## Email

Notification emails (someone shared a site with you, commented, added you to a group) go out
through Amazon SES v2, from an identity you own. Fling brings its own permission to send and the
addresses, nothing else: the identity, its DNS records, the configuration set and the account's
production access stay in your infrastructure, often shared with other apps. Without the module's
`mail` input there is no email, and nothing in Fling offers it.

### Bringing an identity

You need, in the function's region:

- a verified SES **domain identity** for the sender's domain. The domain must not be the sites
  domain itself: onboarding puts records on names under it, which would shadow the sites'
  wildcard. `mail.$SITES_DOMAIN` works (`mail` is a reserved site name, so it is never a site), as
  does any other domain you own. The function refuses to start with a sender on the sites domain;
- optionally a **configuration set**. Name it in `mail` to have every send use it; leave it out and
  the identity's default configuration set, if any, applies;
- **production access** in that region (below). Until then SES only delivers to verified
  addresses.

Then add `mail` to the module call and apply:

```hcl
module "fling" {
  # ...
  mail = {
    from                   = "fling@mail.fling.example.test"
    from_name              = "Example Fling"       # default: INSTANCE_NAME
    reply_to               = "help@example.test"   # default: none
    identity_arn           = "arn:aws:ses:eu-west-1:123456789012:identity/mail.fling.example.test"
    configuration_set_name = "fling-mail"          # default: the identity's own
  }
}
```

`events_topic_arn` (an SNS topic your configuration set publishes bounces and complaints to) is
accepted and not used yet: until Fling handles those events itself, SES's suppression list keeps
bounced and complaining addresses from being sent to again. SES accepts a send to a suppressed
address and drops it.

The function's role may send only from `from` (a `ses:FromAddress` condition), only through that
identity and configuration set. The function sends one `SendEmail` per recipient, with
`List-Unsubscribe` and one-click unsubscribe headers, and tags each message `fling-batch` (the
batch id, also in the `X-Fling-Batch` header) and `fling-events` (the event keys), which your
configuration set's event destinations can filter on.

### Creating an identity

If you have none, this is one way to make one, in your own Terraform beside the module call (the
names are examples; Route 53 is assumed):

```hcl
locals { mail_domain = "mail.fling.example.test" }

resource "aws_sesv2_configuration_set" "mail" {
  configuration_set_name = "fling-mail"
  suppression_options { suppressed_reasons = ["BOUNCE", "COMPLAINT"] }
  reputation_options { reputation_metrics_enabled = true }
}

# Easy DKIM: SES signs with a 2048-bit key; three CNAMEs publish it.
resource "aws_sesv2_email_identity" "mail" {
  email_identity         = local.mail_domain
  configuration_set_name = aws_sesv2_configuration_set.mail.configuration_set_name
}

resource "aws_route53_record" "dkim" {
  count   = 3
  zone_id = data.aws_route53_zone.this.zone_id
  name    = "${aws_sesv2_email_identity.mail.dkim_signing_attributes[0].tokens[count.index]}._domainkey.${local.mail_domain}"
  type    = "CNAME"
  ttl     = 600
  records = ["${aws_sesv2_email_identity.mail.dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

# A custom MAIL FROM domain, so SPF aligns with the From address for DMARC.
resource "aws_sesv2_email_identity_mail_from_attributes" "mail" {
  email_identity         = aws_sesv2_email_identity.mail.email_identity
  mail_from_domain       = "bounce.${local.mail_domain}"
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

resource "aws_route53_record" "mail_from_mx" {
  zone_id = data.aws_route53_zone.this.zone_id
  name    = "bounce.${local.mail_domain}"
  type    = "MX"
  ttl     = 600
  records = ["10 feedback-smtp.eu-west-1.amazonses.com"]
}

resource "aws_route53_record" "mail_from_spf" {
  zone_id = data.aws_route53_zone.this.zone_id
  name    = "bounce.${local.mail_domain}"
  type    = "TXT"
  ttl     = 600
  records = ["v=spf1 include:amazonses.com ~all"]
}

resource "aws_route53_record" "dmarc" {
  zone_id = data.aws_route53_zone.this.zone_id
  name    = "_dmarc.${local.mail_domain}"
  type    = "TXT"
  ttl     = 600
  records = ["v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@example.test"]
}
```

Then pass `aws_sesv2_email_identity.mail.arn` as `mail.identity_arn` and
`aws_sesv2_configuration_set.mail.configuration_set_name` as `mail.configuration_set_name`. SES
verifies the identity once the DKIM records resolve (`aws sesv2 get-email-identity
--email-identity mail.fling.example.test` shows `VerifiedForSendingStatus: true`). Start DMARC at
`p=none` if the domain sends mail from elsewhere too, and tighten it once the reports are clean.

### Production access

A new SES account is in the sandbox in each region: it sends only to verified addresses, at most
200 messages a day and 1 a second. The identity's owner requests production access once per
region, in the console (SES, Account dashboard, Request production access) or:

```sh
aws sesv2 put-account-details --region $AWS_REGION --production-access-enabled \
  --mail-type TRANSACTIONAL --website-url https://$APP_DOMAIN \
  --use-case-description "Notifications to signed-in members of our Fling instance: shares, comments, group changes. Each email has one-click unsubscribe."
aws sesv2 get-account --region $AWS_REGION --query '{production: ProductionAccessEnabled, quota: SendQuota}'
```

AWS answers within about 96 hours. Quotas (messages a day, a second) are per account and region,
counted in recipients; Fling defers a batch to the next UTC day when SES reports the daily quota
spent, and logs a warning the first time each day.

### Checking it

After the apply and a deploy, `/.well-known/fling` advertises the `email` capability. Sign in as an
admin, open **Admin → Mail** (`/admin/mail`), check the settings it shows and send a test email to
a real mailbox: it shows SES's message id or the mapped error (`rejected: MessageRejected` usually
means the identity is not verified or the account is in the sandbox). In the received message's
headers, check that SPF, DKIM and DMARC pass and align with the From domain. Fling never sends a
message to check the setup on its own.

## Outside invitations

By default only the people the email policy admits (`ALLOWED_EMAIL_DOMAINS`, `ALLOWED_EMAILS`) can
sign in; admins (`ADMIN_EMAILS`) are among them. `INVITES=on` lets people from outside in by
invitation:

- **Sharing invites a guest.** Anyone signed in who adds an outside address to a site's audience or
  to a group invites that person as a guest: a reviewer who sees and comments on what is shared with
  them, and on public sites, and nothing else. Each person invites at most `INVITES_PER_DAY` (20 by
  default) new outside addresses a day; past it, the change is refused (`too_many_invites`).
- **Admins invite members** from **Admin → Invitations** (`/admin/invitations`): a full user, like
  anyone the policy admits. Revoking an invitation there cuts that person off on their next request,
  and puts them on the edge's revocation list, so their `fling_site` cookie stops opening
  members-level sites within seconds too. The maintenance tick takes entries off the
  list after 30 days.
- **Guests sign in with an emailed link**, single use, never at the OIDC issuer (which usually
  admits only your organisation): the share's notification email carries their first one, and the
  login page offers "Email me a sign-in link" for later.

It needs [Email](#email): the function refuses to start with `INVITES=on` and no mail. With it on,
`/.well-known/fling` advertises the `invites` capability and the clients show the invitation forms;
**Admin → Settings** shows the values the instance runs with. Turning it off again stops every
invitation counting at once (invited people are signed out on their next request); the invitation
records stay, and count again if it is turned back on.

## Indexing and share-link referrers

Sites are not indexed, and a share link's address (`s--<token>.<sites domain>`, the secret) is not
sent on as a Referer. What the site router can do on its own, at viewer-request:

- `/robots.txt` on every sites host, share links and unknown hosts included, is rewritten to
  `_fling/robots.txt` (`User-agent: *`, `Disallow: /`) before any lookup. A site's own
  `robots.txt` is never served. The object is in the sites bucket, so this needs no Terraform: the
  rewritten request goes to the same S3 origin, and a request for `/_fling/robots.txt` itself takes
  the `_fling/*` behaviour to the same object.
- The responses the router makes itself (the redirects to sign in, the trailing-slash 301, the
  405, the `/_fling-pass` redirects) say `X-Robots-Tag: noindex` on every sites host, and
  `Referrer-Policy: no-referrer` on a share host.
- The 404 page and the review shell say `noindex` and `no-referrer` in meta tags, on every host.
- `/_fling-version` answers 204 with `X-Fling-Version: <version id>`, the version the host serves
  at that moment, after the same access checks as the site's pages (the preview shell asks it
  before it draws a thumbnail). The router answers it itself, so the header reaches the browser
  without any Terraform; the files S3 serves do not carry it.

Known limits: a viewer-request function never sees the response, so the files S3 serves get
neither header. On a site-name host, `robots.txt` alone keeps them out of search engines. On a
share host the browser applies its default policy (`strict-origin-when-cross-origin`), so a page's
cross-origin requests send `Referer: https://s--<token>.<sites domain>/`. Adding the headers to
those responses takes infrastructure: the site router (or a second function) associated at
viewer-response on the sites distribution, adding `siteResponseHeaders(host)` from
`packages/shared/src/site-routing.ts`, or a response headers policy (which cannot tell share hosts
from site hosts, so it would set `no-referrer` on every site). Separately, on any platform, a page
can set its own `<meta name="referrer">`, which the browser obeys over the header.

## Site servers

A site whose version has `_fling/server.mjs` runs it for its own `/api/*`
([the design](../../docs/design/site-servers.md)). On AWS each such site gets a Lambda Web
Function, which the API creates at publish time inside a fence Terraform draws. Turn it on in two
places: the module's `servers = { enabled = true }` (apply), and the instance's `SERVERS` (who may
publish one, in `INSTANCE`; redeploy). Off, none of [`servers.tf`](infra/servers.tf) exists and a
plan of an existing instance shows no changes.

What Terraform builds:

- **The fence** on the API's role (`site-servers` policy): Web Function actions (IAM prefix
  `lambda:`) only on `web-function/<namespace>-<env>-<name>-site-*` and what is under it (by name:
  Web Functions do not evaluate tag conditions on `CreateWebFunction`), `iam:PassRole` only on
  the server role, the zip bucket, the servers' log groups (`/aws/lambda/web/<prefix>*`), and
  `lambda:PassNetworkConnector` on the connector. `GetWebAccountSettings` and `ListWebFunctions` are
  account-wide. `GetWebFunctionRevision` returns a revision's environment, site secrets included,
  in plain text: only the API's role may call it.
- **The server role** (`<…>-server`) every revision runs as: it may write its own log groups and
  nothing else.
- **The zip bucket** (`<bucket_prefix><…>-server-zips`), versioned. Its policy lets Lambda read
  object versions for this instance's revisions only. A revision names the object version it was
  made from and Lambda reads it at every start, so deleting that version, or Lambda's statement,
  fails the revision for good: there is no noncurrent-version expiry, and the API deletes zips only
  with their revisions.
- **`site-secrets-key`** and **`site-data-key`** in SSM (see [Secrets](#secrets)).
- **`/api/*` on the sites distribution**: every method, CachingDisabled, AllViewerExceptHostHeader,
  the site router at viewer-request, the server status function at viewer-response (below), and
  a response headers policy that removes
  `lambda-web-logstream` (it names the function and the revision). The router switches a server's
  requests to the site's endpoint with an inline origin access control config (`originType:
  lambda`, `always-amz-auth`); no OAC resource is needed. It sets `x-forwarded-host` to the site's
  host, since the function sees its endpoint's domain as `Host`, and waits up to 120 s for its
  answer (`readTimeout`, the most CloudFront allows without a quota increase; the distribution's
  origins wait 30 s).
- **The server status function** (`<…>-server-status`, viewer-response on `/api/*` only). The
  sites distribution's custom error responses turn every 403 and 404 from an origin into the
  sites' 404 page, and a viewer-response function doesn't run on an answer of 400 or more, so
  the server runtime sends a server's 403 or 404 as `300` with `x-fling-status: 403|404`, and this
  function puts the real status back and removes the header. `300` is below 400, isn't a redirect
  to Fetch without a `Location`, may carry a body, and if the function were ever skipped a client
  would still see neither a success nor a redirect. Any answer without the header, a server's own
  `300` among them, goes out unchanged. Terraform creates it with a pass-through placeholder; the
  deploy publishes its code.
- **Egress `none`** (`servers.egress`, the default): a VPC with two subnets, no internet or NAT
  gateway and a security group with no rules, and a network connector into it
  (`aws_lambdacore_network_connector`, up to ten minutes to create) that every revision names. The
  module sets the function's `SERVERS_EGRESS` from `servers.egress`. `open` builds neither, and
  servers reach the internet.
- **The API's plumbing** in its environment: `SERVER_FUNCTION_PREFIX`, `SERVER_INSTANCE`,
  `SERVER_ROLE_ARN`, `SERVER_ZIP_BUCKET` and, with egress `none`, `SERVER_NETWORK_CONNECTOR_ARN`;
  and beside its secrets in SSM, `sites-distribution-arn` (the API puts it in each function's
  resource policy, letting only this distribution invoke its `live` endpoint). It is in SSM, not
  the environment, because the sites distribution reaches the API for view counts, which would
  make the function's environment and the distribution depend on each other. Its timeout is at least 60 s, for the start probe.

What the API does ([`src/servers/`](src/servers/)):

- **One function per site**, `<prefix><siteId>`, with two IAM-authenticated HomeRegion endpoints
  (`autoDeploymentMode: Disabled`): `live`, which CloudFront reaches, and `probe`, which only the
  API calls. A version is a revision (Node 24, Arm) built from its zip: the server runtime
  ([`server-entry.mjs`](scripts/server-entry.mjs)), the bundle, and the version's files for
  `file()`, up to 50 MB of them. A changed secret or limit makes another revision of the same
  version. Both log groups get 7 days' retention when the function is created.
- **Publishing**: the revision is made and waited for (Active within 60 s, polled every second),
  the `probe` endpoint is pointed at it and asked, and only once the probe passes do `live`'s
  revision weights move to it. A rollback moves them back. The kill switch (an admin's stop,
  archiving) sets `live`'s `rateLimit` to 0 (503 EndpointDisabled).
- **Limits**: the wall time and the body size are enforced by the server runtime; Lambda's
  `timeoutSeconds` (3 to 900) is a backstop. The wall time is at most 120 s, how long CloudFront
  waits: the adapter says so (`maxTimeoutSeconds`), the core runs a longer `SERVER_TIMEOUT_SECONDS`
  as 120 and refuses an admin's raise past it (400 `limit_too_high`). `SERVER_RPS` is `live`'s `rateLimit`,
  `SERVER_ENVIRONMENTS` its `maxEnvironments`. `SERVER_CPU_MS` has no AWS equivalent.
- **Logs**: what a server prints, and the request line the server runtime prints for each request
  (method, path, status, time to headers, viewer id, version), are read back from
  `/aws/lambda/web/<function>` with FilterLogEvents.
- **Deleting a site** deletes its function, both log groups and its zips; retention deletes a
  version's revisions and zip. Maintenance also deletes functions whose site is gone and
  log groups Lambda wrote again after their function was deleted.

**Site data and site files** ([the design](../../docs/design/site-data.md)) need egress `open`.
A server reaches them over HTTPS at `https://$APP_DOMAIN/api/_site-data/<op>`, with a per-site
token Fling signs with `site-data-key` and gives it as `FLING_DATA_URL` and `FLING_DATA_TOKEN`
beside its secrets. The token changes each time a server version goes live and each time the
site's owners or publishers change, and Fling gives the live server the new one at once. With egress `none` the servers' VPC has no route to Fling, so the instance
advertises `siteData`, `siteFiles` and `siteRealtime` as false and the helper's `db` and `files`
answer `site_data_unavailable`. Documents go in the instance's DynamoDB table and files in the
sites bucket under `site-data/<siteId>/`, so there is nothing else to build; with egress `open` the
module also gives the sites bucket a CORS rule for `https://*.$SITES_DOMAIN` (PUT, GET and HEAD),
so a site's page can use the links its server makes. Watches ride on the live rooms' WebSocket API
where live rooms are on. A site's quotas are `SITE_DATA_BYTES`, `SITE_FILES_BYTES` and
`SITE_FILE_BYTES` (above); the maintenance schedule builds new indexes, sweeps expired documents,
settles uploads and deletes a purged site's data. Each data call is a DynamoDB request or two, and
a watch's pings are WebSocket messages, which the API function sends.

**The vCPU quota.** Each environment takes 2 Arm vCPUs, and the account has a quota for every
Web Function together (`aws lambda-web get-web-account-settings`, `maxTotalArmVCpus`; not
adjustable in Service Quotas, so ask AWS). The API refuses the first new server of a cold start
with 409 `servers_quota` when `SERVERS_MAX_SITES` × `SERVER_ENVIRONMENTS` × 2 exceeds it: at the
defaults (50 × 2 × 2 = 200) that is the whole of a 200 vCPU quota. Lower `SERVERS_MAX_SITES`, or
ask for more.

**Known limits on AWS.**

- A request to a site server takes at most 120 s, a stream included, and CloudFront cuts a stream
  that is silent for 120 s.
- A site server's 403 or 404 reaches the browser through the server status function: between
  first applying `servers.enabled` and the next deploy, which publishes its code, it arrives as
  `300` with `x-fling-status`. Deploy after turning servers on.
- A site secret can't have one of Fling's reserved names (`AWS_*`, `LAMBDA_*`, `FLING_*`,
  `_X_AMZN*`, `PORT`, `HOST`, `PATH`, `TZ`, `LANG`, `_HANDLER`, `FILES`), on any platform:
  setting one, or declaring one in `fling.json`, is refused with 400 `invalid_secret_name`.

## Route table size and format

The site router reads every site's route from a CloudFront KeyValueStore, which holds 5 MB. In the
`json` route format that is room for about 30–50k live sites, fewer with many Paths or share
links ([sizing](../../docs/platforms/aws.md#8-gaps-and-open-questions)). Maintenance logs the
store's size every run (`route table usage`) and `route table nearly full` from 70%, which raises
the `RouteTableFull` alarm in the instance's metric namespace (`Fling/<name>`); give it
`alarm_actions` to be told. **Admin → Routes** shows the same.

Each live Path is a key of its own, so one site with many Paths takes room from every other site.
The module's `paths_per_site` (default 200, at most 1000) caps the live Paths one site may have;
archived Paths have no key and don't count.

To make room, an admin chooses the `compact` format there: about a third of the size, with each
share link a pointer to its site's route. Route writes take the new format at once, and
maintenance rewrites every site's routes into it, a page at a time over the next runs; the page
shows how far it has got. Choosing `json` again rewrites them back.

**Before rolling back to a release before 0.16.0**, choose `json` in Admin → Routes and wait
until the page says the rewrite has finished: those releases' site router reads only `json`.

### Saved queries

The module saves three CloudWatch Logs Insights queries on the API function's log group, under
`<namespace>-<env>-<name>/` in **CloudWatch → Logs Insights → Saved queries**. Pick one, choose a
time range and run it:

| Query | What it shows | From the log line |
|---|---|---|
| `maintenance-lap` | How many laps of every site maintenance finished each day: their average and longest length in ms, how long the sweep worked at them (`workMs`), over how many runs, and how many sites a lap went through. A lap's length is how long a site waits for what nothing queued; while one run gets round every site it is the schedule's 15 minutes, and the work and the runs are what grow with the number of sites. | `maintenance lap` (`lapMs`, `workMs`, `runs`, `sites`) |
| `route-table-usage` | The KeyValueStore's size each hour: bytes, the 5 MB limit and the percentage. From 70% the line is `route table nearly full`, which also raises `RouteTableFull`. | `route table usage`, `route table nearly full` (`bytes`, `limitBytes`, `percent`) |
| `kvs-write-retried` | Each hour, how many KeyValueStore writes had to retry because another write changed the store's ETag first, and the most attempts one took. Many an hour means publishes are colliding. | `kvs write retried` (`attempts`) |

The function logs in the Text format, so each JSON line follows Lambda's own prefix: the queries
match the message as text and parse the numbers out of it. **Admin → Routes** shows the last lap's
length and when it finished.

## Webhooks

A site's owners can add [webhooks](../../docs/design/webhooks.md): URLs Fling POSTs a signed message
to for each form response, suggested edit, publish and comment. Turn them on in the module:

```hcl
webhooks = true
```

That sets `WEBHOOKS` on the function, creates the `site-secrets-key` parameter if site servers
haven't already (`SITE_SECRETS_KEY`, which seals the signing secrets; never replace it), and the
EventBridge Scheduler schedule that invokes the function every minute with `{"fling":"notify"}`
(`infra/tick.tf`), which delivers them. Mail needs the same schedule; it exists with either. The
function sends from Lambda, which can't reach a private network or a metadata service.

Never set `WEBHOOKS_ALLOW_PRIVATE` on a deployed instance: it lets webhooks call `http://` URLs and private addresses, for local runtimes and the e2e only. The core ignores it in production, and the module refuses it.

## Embedding

`EMBED_ORIGINS` lets another app, a chat for example, show a site or its review page inside its own
page. Name the app's origin:

```hcl
instance = {
  EMBED_ORIGINS = "https://chat.example.test"
}
```

Each person connects the app to Fling first (the same connection AI assistants use). The app then
asks for an address, good once and for 60 seconds, that signs its frame in as them. That sign-in
views sites and takes part in their reviews, for at most 12 hours. It can't manage or publish sites,
or reach the account or the admin pages. It ends when they disconnect the app or lose their access.
With `MCP_AUTHORIZATION_SERVER`, connections are held by that server, so disconnecting there takes
effect at the end of the 12 hours.

The frame's cookies are partitioned: a browser that refuses them (WebKit's private windows do) shows
a page saying the view is signed out, with a link to Fling.

## Deleted sites

With `SITE_DELETE=soft`, the default, deleting a site takes it down and frees its name at once,
but leaves its files where they were in the sites bucket (`SITES_BUCKET` in `AWS_DEPLOY_CONFIG`,
`<bucket_prefix><namespace>-<env>-<name>-sites`):

- `sites/<siteId>/`: every kept version's files (`sites/<siteId>/<versionId>/…`), their manifests,
  the thumbnail, a site server's bundle, and the recovery file, `deleted.json`.
- `sites/<pathId>/`: each of the site's Paths, with a `deleted.json` of its own. A Path deleted on
  its own leaves only its prefix.

`deleted.json` (`format: 1`) holds the site's records as they were: the site (name, owners,
publishers, audience, current version, whether it was archived), its versions, comments and form
responses, its Paths' folders and ids, the names of its secrets (never a value), who deleted it,
when, and the bytes kept. A Path's holds its Path record and versions. A deleted-site record in
the Table lists the site for admins. Nothing serves a kept prefix: its routes are gone.

**Restoring, and deleting for good**, are done on **Admin → Deleted** in the web app, by an admin
signed in to it as themselves: not with an API key, an MCP connection or while impersonating, so a
leaked credential can't put back what someone took down. **Restore…** puts a site back under its
own name or another, with its Paths, versions, comments and the people it was shared with
(the Guide's **Deleted sites** page, `/guide/admin/deleted`, says what comes back).
**Delete for good** removes the kept files, the recovery files and the deleted-site record. Both
are audited. `fling admin deleted [name]` and the `fling_admin_deleted` MCP tool list what is kept
(with each site's id in the tool's answer and with `--json`), and link to the page.

Kept files stay until an admin deletes them for good, or the [archive policy](#archive-policy)
purges them `PURGE_DELETED_DAYS` after their delete. A bucket lifecycle rule can't do it for you: a
kept prefix sits among the live sites' prefixes under `sites/`, and nothing in its keys tells it
apart. Delete for good what nobody will need, or set `PURGE_DELETED_DAYS`.

**What it costs.** Kept files are billed like live ones. **Admin → Usage** has a line for them:
how many deleted sites and Paths are kept, and about how much they take (the sizes of their
versions, a guide).

**Switching to `hard`** affects later deletes only. Those kept stay kept, and Admin → Deleted still
restores them and deletes them for good. A hard delete removes the files at once, writes no
recovery file or record, and is audited.

### Recovering a site by hand

When a restore can't, the files are still in the bucket. That happens when Admin → Deleted answers
`recovery_unreadable` (a recovery file written long before by a release whose records had another
shape), or when the Table was restored from a backup without the deleted-site record, so the site
isn't listed at all.

1. **Find the prefix.** Listed, the site's id is in `fling admin deleted <name> --json`
   (`siteId`, and each Path's `pathId`). Not listed, find the recovery files and read each one's
   `site.name` (a Path's: `siteName` and `path.folder`):
   `aws s3 ls s3://$SITES_BUCKET/sites/ --recursive | grep /deleted.json`.
2. **Read the recovery file**:
   `aws s3 cp s3://$SITES_BUCKET/sites/<siteId>/deleted.json -`. `site.currentVersionId` is the
   version that was live, and `site.owners`, `site.publishers` and `site.audience` who had it;
   `paths` lists its Paths' folders and ids.
3. **Publish it again.** Download that version,
   `aws s3 cp --recursive s3://$SITES_BUCKET/sites/<siteId>/<versionId>/ ./recovered`, leave out
   `_fling/` (a server's bundle: publish a server from its source), then
   `fling deploy ./recovered --name <name>` and set who can open it. Each Path the same way, from
   `sites/<pathId>/<versionId>/` (its `deleted.json` names the version), with `--path <folder>`.

Comments, form responses and older versions don't come back this way; they stay readable in
`deleted.json` and the bucket. Once it is published again, delete the old prefixes by hand
(`aws s3 rm --recursive s3://$SITES_BUCKET/sites/<siteId>/`) if Admin → Deleted doesn't list them.

### Known risks

- **An old recovery file may not restore.** Only the current release reads `deleted.json`, in one
  format. One written long before a change to the records may be refused with
  `recovery_unreadable`; its content is still in the bucket, to recover by hand. It is readable
  JSON, but not a stable interface for other tools.
- **A late upload can land in a kept prefix.** A presigned upload URL handed out just before the delete
  (good for at most 15 minutes) can still write a file into the kept prefix. Nothing serves it, and
  Delete for good removes it with the rest.

## Archive policy

The archive policy archives the sites nobody uses, can delete what it archived, and can purge what
soft deletes kept. It is a step of maintenance, so it runs on every platform on maintenance's own
schedule, and it is off until you set it: every setting but the warning is 0 unless set.

1. **Turn it on.** Set `ARCHIVE_INACTIVE_DAYS` in `INSTANCE` (and `ARCHIVE_WARN_DAYS`,
   `DELETE_ARCHIVED_DAYS`, `PURGE_DELETED_DAYS` as you want them; see the
   [table](#instance-configuration)), and deploy. Settings that contradict each other (a warning
   as long as the wait, deleting without archiving) stop the API starting, and the deploy's check
   of `/.well-known/fling` fails.
2. **Read the dry run.** It starts in dry run: it works out what it would do and does nothing, and
   sends no email. **Admin → Archive policy** (or `fling admin archive-policy`) shows the settings,
   why it is paused if it is, and what it would do in the next 7 days. Maintenance fills the list
   as it reaches each site, from its queue and its sweep (`MAINTENANCE_SWEEP_ENABLED`), so give it
   a day or so after the deploy.
3. **Go live.** An admin turns it live on **Admin → Archive policy**, from their browser session
   (not an API key or MCP), audited as `archive_policy.switch`. Nothing is archived or deleted until
   its owners have been warned `ARCHIVE_WARN_DAYS` before while it was live, so going live the first
   time warns the overdue sites first. **Back to dry run** there stops it again, but keeps the
   warnings given: a site warned before, and unused since, is archived as soon as it is live again.

It is paused while views aren't counted, and until they have been for `ARCHIVE_INACTIVE_DAYS`
without a break, since a site nobody viewed can't be told from one nobody could count: an instance
that has just turned `SITE_VIEW_COUNTS` on waits that long. Purging goes on while paused. A site's
owners exempt it with Keep (`fling keep`, the site's Settings). Everything it does is on the audit
log with `archive-policy` as the actor. The Guide's **Archive policy** page
(`/guide/admin/archive-policy`) is the admin's view of it.

**What it costs.** Viewing a site costs nothing more: views are counted as they already are.
While `ARCHIVE_INACTIVE_DAYS` is on, every read of one site's details (its page in the web app,
`fling info`, `fling_info`) of a site that isn't kept also reads the policy's record and the
view-counting switch and, while live and not paused, a live site's activity record (and its
versions, for a site with no activity record): a few Table reads more. Maintenance reads the
activity record of each site it looks at, queues the site for its next policy date (in dry run, a
site due now again each day), writes the policy's record when view counting starts or stops, and
writes a site only to warn, archive or delete it. Admin → Archive policy reads up to 500 entries
of the maintenance queue, up to 100 of those sites with their activity records, the deleted-site
records due a purge in the next 7 days (in pages of 50), and the latest 500 audit entries.

## Link previews in Slack

**Optional.** Without it, Slack previews a private site's link as the sign-in page.

Slack builds a link's preview on its own servers, signed in as nobody, so a private site's link
only ever shows the sign-in page's card. With a Slack app, Fling makes the preview itself. When
someone posts a link to a site (any page of it, or its review or site page on the app), Slack
tells Fling who posted it. If that person can open the site, Fling sends a card with the home
page's title and thumbnail, when it was last published and by whom, who can open it (unless
that is everyone signed in), and
**Review** and **Open** links (the title opens the review page too, with comments on). Every other link gets a neutral card with only what
the address shows (the site's name), since Slack makes no preview of its own for a domain an app
claims.

Fling knows the poster by the email address on their Slack profile, so they must have signed in
to this Fling at least once with that address. The card is posted for the whole channel, as a
screenshot would be. Opening the site still needs access.

1. Create the app at <https://api.slack.com/apps> → **Create New App** → **From a manifest**, in
   your organisation's workspace. Paste
   [docs/slack/manifest.yml](../../docs/slack/manifest.yml) with its placeholders replaced: your
   app's host (`APP_ORIGIN`) and your `SITES_DOMAIN`.
2. **Install to Workspace**, then copy two values into files:
   - the **Bot User OAuth Token** (`xoxb-…`), under **OAuth & Permissions** (Slack may call it
     the bot token);
   - the **Signing Secret**, under **Basic Information → App Credentials** (click **Show**). It is
     not a token, so Slack doesn't list it with them.

   Fling needs no **App-Level Token** (`xapp-…`): that is for Socket Mode, and Fling takes Slack's
   events over HTTPS. Leave **Socket Mode** off, or Slack sends Fling nothing.
3. Add `slack-signing-secret` and `slack-bot-token` to the module's `manual_secrets`, apply, and
   write them:

   ```sh
   aws ssm put-parameter --region "$AWS_REGION" --overwrite --type SecureString \
     --name "${SSM_PREFIX}slack-signing-secret" --value "file://slack-signing-secret.txt"
   aws ssm put-parameter --region "$AWS_REGION" --overwrite --type SecureString \
     --name "${SSM_PREFIX}slack-bot-token" --value "file://slack-bot-token.txt"
   ```

   Delete the files afterwards. While either secret holds `unset`, the app stays off. New
   function instances read the secrets, so redeploy (or wait for a cold start).
4. Under **Event Subscriptions** in the Slack app, check that the request URL shows **Verified**:
   Slack sends a signed challenge to `/api/integrations/slack/events`, which only answers once both
   secrets are set.

`/.well-known/fling` then advertises `slackUnfurls`, and Admin → Settings lists
`SLACK_SIGNING_SECRET` and `SLACK_BOT_TOKEN` as set. To turn previews off, uninstall the app from
the workspace, or put `unset` back in either secret.

## Claude's sandbox: allow your Fling's host

Claude's code execution runs in a sandbox whose network goes through a proxy, and the proxy only
lets through the hosts Claude's settings allow. Until your Fling's host is on that list, Claude
can't upload the files it made there: it stops and tells the user which host to allow, and types
every file out again in the chat only if asked, which is slow, costly and can break a big site. Once the host is allowed, `fling_upload_begin`
gives Claude a script that zips the files and uploads them to a signed URL on your Fling's own
host, so allow the host of `APP_ORIGIN` (for example `fling.example.com`) and nothing else. On
AWS that means no S3 host either: the upload goes through the API, in parts under Lambda's request
limit.

Whoever administers Claude for your organisation sets this once, on claude.ai in a web browser:

1. Open **Organization settings → Capabilities** (an Owner, on a Team or Enterprise plan). On a
   paid individual plan, it's **Settings → Capabilities**. The Free plan allows only package
   managers.
2. Under **Code execution and file creation**, turn on **Allow network egress**.
3. Add your Fling's host, for example `fling.example.com`, to **Additional allowed domains**.

The change applies at once, in open chats too. To check it from a chat with code execution, ask Claude to run
`curl -sS -D - -o /dev/null https://<your Fling's host>/.well-known/fling`. An `HTTP/2 200` means
the host is allowed. An `X-Proxy-Error` header, or `CONNECT tunnel failed, response 403`, means it
isn't yet. Users see the same steps in the Guide (**Let Claude upload its files**, at
`/guide/start/claude-uploads` on your Fling), with your Fling's host filled in, and Claude links
them there when it can't reach the host.

## Rollback

Run the **Deploy** workflow by hand from `main` (Actions, Deploy, Run workflow) with `ref` set to an
older release tag, e.g. `v0.7.0`. It rebuilds and redeploys that release: API, UI, error page and
site router together. The same with the current tag redeploys it.
Old UI assets are still in the bucket, so nothing breaks while it runs.

Table items and KeyValueStore keys are not rolled back. Keep the data model backwards compatible, or
roll forward. Data migrations are written expand/contract so a rollback across one is survivable
(see [Data migrations](#data-migrations)); the one exception is a contract step, which is run by
hand and says so. A single site rolls back with `fling rollback <name> <versionId>`.

Rolling back to a release from before audiences: its API and site router ignore an audience, so a
restricted site is open to every signed-in member until you roll forward again (the audiences are
kept). Rolling back to a release from before groups keeps the groups but lets no one in through
them: a site whose audience names a group is shut to the group's members until you roll forward.

## Data migrations

Stored data is changed by migrations in `apps/api/src/migrations/NNNN-*.ts`, written once against
the Table port, idempotent and resumable (the runner keeps a checkpoint and a lock with a lease in
`MIGRATION#NNNN` items). The deploy runs the pending ones right after the new code is live, by
invoking the function with a non-HTTP event that only IAM principals with `lambda:InvokeFunction`
can send (a function URL request is always an HTTP event):

| Payload | Does |
| --- | --- |
| `{"fling":"migrate"}` | Runs pending migrations until shortly before the invocation times out; returns the report. Call again until `"done": true`. |
| `{"fling":"migrate","dryRun":true}` | The same, reading only: reports what it would write. |
| `{"fling":"migrate","only":["0002"]}` | Runs just those, including opt-in ones. |

By hand, with your own SSO credentials:

```bash
aws lambda invoke --region "$AWS_REGION" --function-name "$FUNCTION" \
  --cli-binary-format raw-in-base64-out --cli-read-timeout 0 \
  --payload '{"fling":"migrate","dryRun":true}' /dev/stdout
```

A report lists each migration with `status`: `up-to-date`, `completed`, `partial` (out of time,
call again), `busy` (another run holds its lock; a crashed run's lease runs out within 2 minutes),
`skipped` (opt-in) or `pending` (an earlier one didn't finish). Progress is also logged.

**Required permissions**: `lambda:InvokeFunction` on the function for the deploy role, and
`dynamodb:Scan` on the table for the function role. The module grants both unless
`enable_data_migrations = false`. Without them the deploy warns ("Data migrations NOT run") and
carries on; that is safe, as every migration is written so the code serves correctly before it has
run.

### 0001: site-centric keys, and its rollback story

0001 copies every site to `SITE#<id>/SITE` and every version to `SITE#<id>/VERSION#<versionId>`,
deleting nothing; `USER#<email>/SITE#<name>` stays as the user's index item. The release that
ships it writes both layouts and reads both, so:

- **Before and during the migration** (the minutes between the code going live and the migrate step
  finishing) everything is visible: reads fall back on the old keys.
- **Rolling back** (Deploy with an older `ref`) is survivable: the old code reads only the old keys,
  and they stay complete. It ignores the new items.
- **Rolling forward** again needs nothing: reads take the newer copy of a site and the union of
  both places' versions, so whatever the old code did while rolled back shows.

**Contract (0002, opt-in, run by hand).** Once nobody will redeploy code from before 0001, run
`{"fling":"migrate","only":["0002"]}`: it brings site records up to date and deletes the old
version keys. After it, rolling back to pre-0001 code would show sites without versions. The
header of `apps/api/src/migrations/0002-*.ts` has the full order.

## Rehearsing a data migration (point-in-time copy)

Before a migration first runs in production, rehearse it on a copy of the production table restored
to a point in time. Production is never touched: the copy is a separate table and nothing points at
it. Use your own SSO credentials (the deploy role can't do this), from a checkout of the commit that
will be deployed, after `pnpm install`.

1. **Check point-in-time recovery is on** (`ENABLED`):

   ```bash
   aws dynamodb describe-continuous-backups --region "$AWS_REGION" --table-name "$TABLE" \
     --query ContinuousBackupsDescription.PointInTimeRecoveryDescription.PointInTimeRecoveryStatus
   ```

   If it is off, take an on-demand backup instead (`aws dynamodb create-backup --table-name
   "$TABLE" --backup-name fling-rehearsal`) and restore it with
   `aws dynamodb restore-table-from-backup --target-table-name "$COPY" --backup-arn <arn>`.

2. **Restore a copy** (minutes to tens of minutes; it starts empty of TTL settings, which doesn't
   matter here):

   ```bash
   COPY="$TABLE-rehearsal-$(date -u +%Y%m%d%H%M)"
   aws dynamodb restore-table-to-point-in-time --region "$AWS_REGION" \
     --source-table-name "$TABLE" --target-table-name "$COPY" \
     --use-latest-restorable-time --billing-mode-override PAY_PER_REQUEST
   until [ "$(aws dynamodb describe-table --region "$AWS_REGION" --table-name "$COPY" \
     --query Table.TableStatus --output text)" = ACTIVE ]; do sleep 30; done
   ```

3. **Dry run** (reads only: counts per kind, anomalies already in the data, what would be written):

   ```bash
   pnpm --filter @fling/platform-aws migrate:rehearse --table "$COPY" --live-table "$TABLE" \
     --region "$AWS_REGION" --dry-run
   ```

4. **Rehearse** (runs the migrations on the copy, then verifies):

   ```bash
   pnpm --filter @fling/platform-aws migrate:rehearse --table "$COPY" --live-table "$TABLE" \
     --region "$AWS_REGION"
   ```

   It refuses to run on the live table: `--live-table` (the module's `table_name` output, or
   `FLING_LIVE_TABLE`) is required, and `--table` must be a different table with a different ARN.
   It prints the copy's `RestoreSummary` when AWS reports one, but doesn't require it (AWS has left
   it empty on a point-in-time restore). It must end `Verification: PASSED`, after
   checking:
   - counts per kind before and after: nothing of the old layout lost or changed, one site record
     per old site and one copy per old version;
   - every user's sites resolve through the new layout (claim → `SITE#<id>`), every site's versions
     and current version are in its partition, and every name claim points at a matching site
     record;
   - the API (Records) serves every user's site list and every claimed site exactly as before.

   Warnings list anomalies already in the data (copied as they are), such as a site record no
   claim points at. Read them: such a site is not reachable by name after 0001.

5. **Check idempotence and resuming**: run step 4 again (`up-to-date`, `PASSED`); optionally
   restore a second copy, interrupt step 4 with Ctrl-C mid-way, and run it again: it waits out the
   lease (`--lease-seconds`, default 120) and resumes from the last checkpoint.

6. **Delete the copy**:

   ```bash
   aws dynamodb delete-table --region "$AWS_REGION" --table-name "$COPY"
   aws dynamodb wait table-not-exists --region "$AWS_REGION" --table-name "$COPY"
   ```

7. **Run it for real**: merge and let the deploy run it, then confirm with a dry run (see Data
   migrations above), which should report `up-to-date`.

## Secrets

SSM SecureString parameters under `$SSM_PREFIX`, read by the function at cold start:

Admin → Settings lists each one under its environment name (`OIDC_CLIENT_SECRET`,
`SESSION_SECRET`, …), set or not, never its value.

| Parameter | Source |
| --- | --- |
| `oidc-client-secret` | The `OIDC_ISSUER` client's secret, put there by hand (One-time setup, step 2) |
| `google-client-id`, `google-client-secret` | A Google client's id and secret, put there by hand (see [A Google client](#a-google-client)) |
| `session-secret`, `site-hmac-key` | Generated by Terraform, never in its state |
| `origin-verify-secret` | Generated by Terraform. CloudFront also sends it to the function URL as `X-Origin-Verify` |
| `slack-signing-secret`, `slack-bot-token` | A Slack app's signing secret and bot token, put there by hand (see [Link previews in Slack](#link-previews-in-slack)) |
| `site-secrets-key` | With `servers` or `webhooks` on: generated by Terraform once (43 characters, read as base64url: 32 bytes), never in its state. `SITE_SECRETS_KEY`, which seals site secrets and webhooks' signing secrets. `secrets_version` leaves it alone: losing or replacing it makes every stored site secret unreadable, and they count as unset until set again |
| `site-data-key` | With `servers` on: generated by Terraform once, never in its state. `SITE_DATA_KEY`, which signs each site server's token for its site data and files (`FLING_DATA_TOKEN`, given to servers only with egress `open`). Replacing it makes servers' tokens stale until each is published again or its secrets change |

To rotate the generated ones, bump the module's `secrets_version` and apply, then redeploy so warm
functions pick them up. Rotating `session-secret` signs everyone out. Rotating `site-hmac-key`
also changes the copy the site router reads from the KeyValueStore: each new function instance
puts it there alongside its first request, and logs `edge key` when done.

## Deploy security (public repository)

- **No AWS keys in GitHub.** The deploy job assumes the app's deploy role over OIDC. The role trusts
  only this repository's `production` environment, and that environment only accepts deployments from
  `main` (a deployment branch policy).
- **Deploys only run releases on `main`.** They run after the Release workflow succeeds on a
  `v<version>` tag, or by hand with a release tag as `ref`; either way the tagged commit must be on
  `main` (checked with `git merge-base --is-ancestor`) and carry that version. The deploy job runs
  on `main` (a `workflow_run` run executes on the default branch; a hand run is started from it),
  so the environment's branch policy holds, and checks out the release's commit. Pull request
  runs, including forks', never get the role or any secret.
- **The deploy role can't read app secrets.** It can update the Lambda code, the UI bucket,
  `_fling/*` in the sites bucket and the CloudFront functions, invalidate caches, and invoke the
  function (to run data migrations; the function does nothing else for a non-HTTP event). The
  sign-in client secret and the signing keys live in SSM, readable only by the Lambda's own role.
- **Logs are public.** They show resource names and the role ARN, which are identifiers, not
  credentials. Never `echo` anything secret in a workflow.
- Anyone who can push a tag can deploy a commit of `main`. Protect `main` (require pull requests),
  and protect `v*` tags (a tag ruleset) to tighten this.

## Costs

About $0 when idle. Lambda, CloudFront (PriceClass_100), DynamoDB on demand, the KeyValueStore,
CloudFront Functions and standard SSM parameters cost nothing or pennies at internal scale. The ACM
certificate is free. The only steady cost is S3 storage of site versions, those of [deleted sites](#deleted-sites) kept
included, about $0.023 per GB-month.

Live rooms are the one part billed per message. API Gateway WebSockets charge for connection
minutes and messages (about $0.25 per million minutes and $1 per million messages), and every
message a client sends, plus every connect and disconnect, is one Lambda invocation with a few
DynamoDB reads; relaying it to the others is a message each. Pointers are throttled in the client
to about 12 a second while someone moves the mouse over a reviewed page, so a busy review session
of a few people is thousands of invocations an hour. `LIVE=false` turns the rooms off.
Logs are kept for 30 days.

Email, with `mail` set: SES charges per message, $0.10 per 1,000 à la carte. Accounts created from
21 July 2026 start on the Essentials plan ($0.16 per 1,000), so switch to à la carte explicitly if
that is all you need. The every-minute schedule is about 43,000 invocations a month, well inside
EventBridge Scheduler's 14 million free ones, and each is a short Lambda invocation with a few
DynamoDB queries: pennies a month.
