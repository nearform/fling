---
title: Settings
part: admin
order: 30
summary: See how the instance is configured; changing it is a deploy.
audience: admin
sources: [apps/web/src/pages/AdminSettings.tsx, apps/web/src/lib/admin.ts, apps/api/src/config.ts, apps/api/src/admin.ts]
verified: 7eece3e
---

The **Settings** page shows how {{instance:name}} is configured as it runs: who may sign in, its
addresses, its brand, which features are on, how it sends email. The settings are read only:
every value comes from the instance's deployment, so whoever runs {{instance:name}} changes it
there and deploys again.

## In the web app

Open **Admin → Settings**. The values are in groups:

| Group | What it holds |
|---|---|
| **Sign-in** | The email domains and addresses that may sign in, the admins, the sign-in provider, and how long an API key may go unused |
| **Sites** | The app's address, the sites' domain, who can open a new site by default, and how many live Paths one site may have |
| **Branding** | The instance's name, the install command it shows, its logo, favicon and colours |
| **Features** | Comments, suggested edits, live review, outside invitations and their daily limit, whether sites count their views, how many versions of each site are kept, what a delete keeps, the archive policy's days, webhooks, site servers: who may publish one, what they may reach, their limits, and the quotas of their site data and files, and the Slack app's secrets for link previews in Slack |
| **Mail** | How email is sent, and from which address |
| **Platform** | Where its data and files are kept |

Each row shows a setting's name, the value the instance runs with, and **set** if the deployment
gave it or **default** if it falls back to Fling's own. Secrets show only whether they are set,
never their value.

Each group links to the part of the deploy guide, for AWS and for Cloudflare, that explains its
settings.

## What you change here, and what at deploy

Nothing on this page changes from the web app. What admins
do day to day is elsewhere:

| You want to | Where |
|---|---|
| Help someone by seeing what they see | [Users](/guide/admin/users-and-invitations#impersonate-someone) |
| Sign someone out everywhere and keep them out, or let them back | [Users](/guide/admin/users-and-invitations#end-someones-access) |
| Let someone from outside in, or take their access away, where invitations are on | [Invitations](/guide/admin/users-and-invitations) |
| Change who can open a site, or delete it | The site's own page, as an admin |
| Restore a deleted site or Path, or delete it for good | [Deleted sites](/guide/admin/deleted) |
| Turn the archive policy live or back to dry run, and see what it will do | [Archive policy](/guide/admin/archive-policy) |
| See what admins did | [Audit](/guide/admin/audit) |
| Make room in the route table, or choose its format | [Routes](/guide/admin/routes) |<!-- requires: viewCounts -->
| Turn view counting on or off for every site | [Usage](/guide/admin/usage#turn-view-counting-on-or-off) |<!-- /requires -->
| Check email is getting through | [Mail](/guide/admin/mail) |<!-- requires: servers -->
| Stop a site's server, change its limits, or find out who a viewer id belongs to | The site's **Server** tab, as an admin ([Logs and the Server tab](/guide/servers/logs#for-admins)) |<!-- /requires -->

Everything on this page is set at deploy by whoever runs {{instance:name}}: who may sign in and
who the admins are, the name and brand, the addresses, and which features are on. See
[Run your own Fling](/guide/run/your-own-fling).

## When it goes wrong

| What you see | What it means | What to do |
|---|---|---|
| "This page is for the instance's admins." | Your address isn't one of the instance's admins. | Ask whoever runs {{instance:name}}. |
| "Stop impersonating to get back to the admin pages." | You are acting as someone else. | Choose **Stop** in the bar at the top. |
| A value isn't what you expected | The deployment didn't set it (it shows **default**), or set it differently. | Ask whoever runs {{instance:name}} to change it and deploy again. |

## Good to know

- A change to who can open new sites by default applies to sites created after it; existing
  sites keep their access.
