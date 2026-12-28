# HowUDey

A working community and jobs site. It needs Node.js 22 and no other packages. All data lives in one database file.

## Try it on your computer

1. Install Node.js 22 from nodejs.org.
2. Open a terminal in this folder.
3. Mac or Linux: `ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='choose-a-long-one' npm start`
   Windows PowerShell: `$env:ADMIN_EMAIL='you@example.com'; $env:ADMIN_PASSWORD='choose-a-long-one'; npm start`
4. Open http://localhost:3000 and sign in with that email and password. The admin page is at /admin.

## Put it online with Render

1. Put this folder in a private GitHub repository.
2. In Render, choose New, then Blueprint, and pick the repository. `render.yaml` sets up the server and its 1 GB disk. This uses a paid plan, because the free plan loses saved data.
3. Fill in ADMIN_EMAIL, ADMIN_PASSWORD (12 characters or more) and CONTACT_EMAIL when asked.
4. When it is live, open Settings, then Custom Domains, and add howudey.com and www.howudey.com.
5. Render shows the DNS records to add where you bought the domain. HTTPS switches on by itself after that.

Any host that runs a Dockerfile also works. Attach a permanent disk at `/data`, or everything is lost at each restart. Run only one copy of the server.

## Settings

| Name | What it does |
|---|---|
| NODE_ENV | Set to `production` online. Sign-in then needs HTTPS. |
| SITE_URL | Your public address, for example https://howudey.com |
| DATA_DIR | Folder on the permanent disk |
| ADMIN_EMAIL, ADMIN_PASSWORD | Creates the admin on first start. Change the password later on the account page. |
| CONTACT_EMAIL | Shown on the privacy, terms and sign-in pages |
| TRUST_PROXY | How many proxies sit in front of the server. 1 online by default. |

## Daily work

- Open /admin to approve jobs, review reports, publish stories and suspend members.
- Five different reports hide a post until you review it.
- Jobs close after 30 days.
- Download a backup every week and keep it private. It holds members' emails.
- Forgotten password: check the request came from the member's own email, find them in /admin, make a reset link, and email it to that address.

## Not included yet

- The site does not send email. New email addresses are not verified, and newsletters go out through a mailing service, using the subscriber download. Include each person's unsubscribe link.
- Paid membership, deals, photo uploads and private messages.
- The privacy policy and terms are plain drafts. Have a Nigerian lawyer review them.

Run the tests with `npm test`.
