---
title: Upgrading Pocket ID to v3 (and finally dropping its volume)
date: 2026-12-11
description: A Renovate PR for Pocket ID v3 turned into a chart swap, a stateless pod, a lost-logo hunt over MCP and a much smaller list of groups.
tags: [k8s, auth]
---

Every app in my homelab signs in through [Pocket ID](https://pocket-id.org): Grafana, Immich, Forgejo, a file browser, a database IDE, a grocery list my partner and I share. It runs on k3s, Flux deploys it from git, and Renovate opens a pull request whenever something has a new version.

On December 11 that pull request said `v2.19.3 → v3.0.0`. One line in a values file. By the evening I had a new Helm chart, a pod with no volume and two user groups where there used to be six. This is how a version bump grew into all of that.

## A quick word on Pocket ID

Pocket ID is an OpenID Connect provider that only knows passkeys. Every app is a **client**: it sends you to Pocket ID, you unlock your passkey, and you come back with a token saying who you are and which **groups** you're in. Groups decide which apps you may open, and apps that read the `groups` claim also use them to pick your role.

That's the whole job, which is why I like it. It's also why an upgrade deserves care: if Pocket ID breaks, I can't log in to anything else to fix it.

## Reading the breaking changes against the cluster

v3 is a big release. The upgrade guide lists renamed environment variables, a new container user, plain `http://` callback URLs refused, email addresses that now ignore case, reserved custom claim names and moved API endpoints.

Instead of guessing which ones applied to me, I checked each one against the live system. The ConfigMap the chart rendered had none of the removed variables. All twelve clients used `https://` callbacks (plus `app.immich://` for the mobile app, which is fine). The database had no two emails differing only in case and no custom claims at all. The pod already ran as uid 1000 with its files owned by that user, so the new default user didn't matter either.

One item did apply, and it would have taken the pod down.

## The folder that wasn't there

v3 wants a writable folder at `/app/cache`. It keeps the GeoLite database and default avatars there, and on the first start it downloads a one-shot tool into it that migrates the database from v2. That tool runs from the folder, so the folder must also allow executing programs.

I was on the community chart from anza-labs. It deployed Pocket ID as a `StatefulSet` (a workload that keeps its own persistent volume) and mounted exactly one folder, `/app/data`. The container ran with a read-only root filesystem, as all my workloads do, and the chart had no option to add volumes. Merging Renovate's PR as it was would have crashed the pod on start.

The fix was to send the cache somewhere writable that already existed: the data volume. Two environment variables, from a tiny ConfigMap:

```yaml
# apps/pocket-id/kustomization.yaml (excerpt)
configMapGenerator:
  - name: pocket-id-env
    namespace: pocket-id
    literals:
      - CACHE_PATH=data/cache
      - TMPDIR=/app/data/cache
    options: { disableNameSuffixHash: true }
```

```yaml
# apps/pocket-id/values.yml (excerpt, anza chart)
extraEnvFrom:
  - configMapRef:
      name: pocket-id-env
```

`TMPDIR` came one commit later. After the upgrade, the log showed `open /tmp/pocket-id-fido-…: read-only file system`: v3 also downloads passkey metadata through a temp file.

Before pushing I took an on-demand Postgres backup, since v3 can't go back to v2 without a restore. Then the first start: `503 Pocket ID is starting` for a few seconds, the log said `Upgrading to Pocket ID v3`, then `Upgraded to Pocket ID v3`, and I could log in again.

## Why stop there?

The workaround worked, but it was a workaround on a chart that hadn't caught up with v3. Meanwhile the Pocket ID team had released an official chart, `oci://ghcr.io/pocket-id/charts/pocket-id`, version 3.0.0, the same day as the app. I rendered it to see what I'd get:

- a `Deployment` with high-availability mode on (`HA_ENABLED=true`), so an update starts the new pod before stopping the old one;
- `emptyDir` volumes (scratch folders that live as long as the pod) for `/app/data`, `/app/cache` and `/tmp`, which makes the cache trick unnecessary;
- `FILE_BACKEND=database` as the default, so uploads go into Postgres;
- non-root, read-only root filesystem, dropped capabilities and no service account token, all by default.

That third point was the one I wanted. My volume held a GeoLite database, seven SVG client logos, a few app assets and some leftovers from an old SQLite migration. None of it was in my nightly backups, which only covered Postgres. With uploads in the database, one backup would cover everything Pocket ID knows.

## 135 lines become 29

The old values file had grown to 135 lines. Once you strip the comments, a good share was empty defaults and placeholders:

```yaml
# apps/pocket-id/values.yml (excerpt, anza chart)
host: "pocket-id.donld.me"
database:
  connectionString: "postgres://overridden-by-secret"
persistence:
  data: { enabled: true, size: 2Gi, accessMode: ReadWriteOnce }
secret: { create: false, name: "pocket-id-secrets" }
config:
  ui:
    useDefaults: true
    settings:
      app: { appName: "Pocket ID", allowOwnAccountEdit: true, sessionDuration: 60 }
      email: { loginNotificationEnabled: false, oneTimeAccessAsAdminEnabled: false, oneTimeAccessAsUnauthenticatedEnabled: false }
      smtp: { enabled: false, host: "", port: "", user: "", tls: "none", from: "", skipCertVerify: false }
backup:
  enabled: false
updateStrategy:
  type: RollingUpdate
  rollingUpdate: { maxUnavailable: "100%", partition: 0 }
```

The new one, without its comments, is this:

```yaml
appUrl: "https://pocket-id.donld.me"
existingSecret: pocket-id-secrets
replicaCount: 1
image:
  repository: ghcr.io/pocket-id/pocket-id
  tag: "v3.0.0"
env:
  FILE_BACKEND: database
  TRUST_PROXY: "true"
  ANALYTICS_DISABLED: "true"
  VERSION_CHECK_DISABLED: "true"
resources:
  requests: { cpu: 100m, memory: 256Mi }
  limits: { cpu: 500m, memory: 512Mi }
```

`existingSecret` points at the Secret External Secrets already built for me, with `ENCRYPTION_KEY` and `DB_CONNECTION_STRING`, so I didn't touch secrets at all. The whole commit removed 144 lines and added 32: the values, the chart source, the ConfigMap from before, and one port in the route (the old Service listened on 80, the new one on 1411).

## One minute of downtime, on purpose

High-availability mode has a rule: Pocket ID won't switch `HA_ENABLED` on while an instance without it is still running. If I had let Helm swap the charts on its own, the new pod would have started next to the old one and refused to boot until the old one died.

So I did it by hand. Suspend the `HelmRelease` in Flux, scale the old `StatefulSet` to zero, push, resume. Helm replaced the `StatefulSet` with the `Deployment` inside the same release, and Pocket ID was back in about a minute. From now on, updates roll with no gap, since both pods speak HA.

## Where did my logos go?

I opened the app list and everything looked right. Then I asked the API for a logo and got `404 Image not found`. For every client.

Changing `FILE_BACKEND` copies nothing. The database still knew each client had an SVG, but the files were on the old volume, and my browser had been showing me cached copies. I had planned to re-upload them by hand anyway. v3 offered a nicer way.

v3 ships an MCP server at `/api/admin/mcp`. I registered Claude Code as a public OAuth client in Pocket ID, granted it access through the new APIs feature, and logged in with my passkey. Claude listed the clients, checked which ones had a logo that loaded, and set each one to an icon URL from [selfh.st](https://selfh.st/icons/), a collection of icons for self-hosted apps:

```text
Forgejo     logoUrl   https://cdn.jsdelivr.net/gh/selfhst/icons/svg/forgejo.svg
Scrutiny    logoUrl   https://cdn.jsdelivr.net/gh/selfhst/icons/svg/scrutiny.svg
…
```

Pocket ID downloads the image once and stores it in Postgres, so the icons don't depend on the CDN afterwards. Two apps had no selfh.st icon, so they got their own favicon or logo URL instead. Every change shows up in the audit log as made via MCP.

## Six groups become two

With an assistant that could read every client and group, I looked at who could open what. It had grown one app at a time:

```text
admin               me
grafana-admin       me
libredb-admin       me
filebrowser-admin   me
filebrowser         me, my partner
immich              me, my partner   (also gated the grocery app)
```

Three apps read the `groups` claim to decide admin rights, each with its own group:

```yaml
# Grafana
role_attribute_path: contains(groups[*], 'grafana-admin') && 'Admin' || contains(groups[*], 'grafana-editor') && 'Editor' || 'Viewer'
# LibreDB
oidcAdminRoles: libredb-admin
# FileBrowser
adminGroup: "filebrowser-admin"
```

The real rule is short: I can open everything and I'm admin everywhere; my partner and I share the family apps. So that's what's left:

```text
admin           me
famiglia-bini   me, my partner
```

```yaml
# Grafana
role_attribute_path: contains(groups[*], 'admin') && 'Admin' || 'Viewer'
# LibreDB
oidcAdminRoles: admin
# FileBrowser
adminGroup: "admin"
```

The order mattered, because a mistake here locks me out of my own tools. First Claude created the family group and added it to the four family apps next to the old groups. Then I pushed the three config changes and logged in again to check I was still admin in Grafana, LibreDB and FileBrowser. Only then did Claude delete the five old groups. The movie request app joined the family list along the way, so my partner can ask for films without asking me.

The last step was deleting the old volume. Nothing mounted it and nothing in git owned it, so I switched its reclaim policy to `Delete` and removed the claim. The local-path provisioner cleaned the folder off the disk.

## What I'd tell you before you upgrade

- **Check the breaking changes against your cluster.** Most of v3's list didn't touch my setup. The one that did was a mount path, and nothing in the release notes would have told me that my chart couldn't add one.
- **Take a backup.** There's no way from v3 back to v2 except a restore.
- **Stop the old pod before turning HA on.** Otherwise the new one refuses to start.
- **Expect your uploads to stay behind** if you switch `FILE_BACKEND`, and don't trust the browser to tell you.
- **Let the first start reach GitHub.** The migration tool comes from there. With strict egress rules, mount the file instead, as the [upgrade guide](https://pocket-id.org/docs/setup/upgrade-to-v3) shows.

If you run Pocket ID on Postgres, the official chart with `FILE_BACKEND=database` gets you a pod with nothing on disk worth losing. Plan for an evening, put your logos back, and use the occasion to look at your groups.
