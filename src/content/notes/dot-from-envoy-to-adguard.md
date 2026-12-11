---
title: Letting AdGuard answer its own DNS-over-TLS
date: 2026-11-27
description: "My DNS-over-TLS went through Envoy for two months. Moving the TLS into AdGuard Home gave me back real client IPs and, later, one filtering profile per device."
tags: [k8s, dns]
---

AdGuard Home is the DNS server for every device in my house. It runs in my k3s homelab, Flux deploys it from git, and it blocks ads and trackers before a page even starts loading. In September I wanted the same filtering on my phone away from home, so I exposed it over DNS-over-TLS at `dns.donld.me`.

The first version needed two small files, and it worked. It also made AdGuard blind: every query from outside looked like it came from the same machine. On October 23 I moved the TLS into AdGuard itself. This is the story of that move, the renewal bug it uncovered the same day, and the feature it unlocked a month later.

## DNS in an envelope

Plain DNS travels in clear text on port 53, so anyone between you and the server can read your lookups or rewrite the answers. DNS-over-TLS (DoT, RFC 7858) puts the same messages inside TLS on port 853. Android calls it **Private DNS**: you type a hostname in the settings, and the phone sends every lookup there over TLS, on Wi-Fi or mobile data.

To serve it you need two things: a certificate for that hostname, and something that ends the TLS connection and hands the query to a DNS server.

## The quick version: Envoy does the TLS

I already had both pieces. Envoy Gateway terminated HTTPS for all my `*.donld.me` sites, with a wildcard certificate from cert-manager. A `Gateway` is the Kubernetes object that lists the ports Envoy listens on, so I added one more:

```yaml
# one listener in infrastructure/envoy-gateway-config/gateway.yml
- name: dns-tls
  protocol: TLS
  port: 853
  tls:
    mode: Terminate
    certificateRefs:
      - name: donld-me-tls
  allowedRoutes:
    namespaces:
      from: All
    kinds:
      - kind: TCPRoute
```

A `TCPRoute` sent the decrypted bytes to AdGuard's normal DNS port:

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: TCPRoute
metadata:
  name: adguard-dot
  namespace: adguard
spec:
  parentRefs:
    - name: homelab-gateway
      namespace: envoy-gateway-system
      sectionName: dns-tls
  rules:
    - backendRefs:
        - name: adguard-dns
          port: 53
```

My phone resolved through it on the first try.

## Every query came from Envoy

Then I opened AdGuard's query log. Every DoT query had the same source address: the Envoy pod. Per-client settings never applied, the statistics lumped my phone and laptop together, and AdGuard's rate limit counted every DoT user as one client.

AdGuard received plain DNS over TCP from Envoy. HTTP proxies pass the real client along in a header like `X-Forwarded-For`, but DNS has no such header. AdGuard also never saw the TLS handshake, so it didn't know which hostname the client had asked for. That second detail would matter later.

As long as someone else ends the TLS, AdGuard can't know who's asking. So the TLS had to end in AdGuard.

## Moving the TLS into AdGuard

AdGuard Home can terminate DoT on its own. It needs a certificate on disk and a port that reaches the pod without passing through a proxy.

The certificate comes from cert-manager, which asks Let's Encrypt for it and stores it in a `Secret`. AdGuard gets its own, covering only the DNS names:

```yaml
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: dns-donld-me
  namespace: adguard
spec:
  secretName: dns-donld-me-tls
  issuerRef:
    name: letsencrypt-prod
    kind: ClusterIssuer
  dnsNames:
    - dns.donld.me
    - "*.dns.donld.me"
```

The pod mounts that Secret as a folder:

```yaml
# excerpt from apps/adguard/deployment.yml
spec:
  securityContext:
    fsGroup: 65532  # makes the key (0440) readable by AdGuard's user
  containers:
    - name: adguard
      volumeMounts:
        - { name: tls, mountPath: /opt/adguardhome/tls, readOnly: true }
  volumes:
    - name: tls
      secret:
        secretName: dns-donld-me-tls
        defaultMode: 0440
        optional: true
```

`optional: true` is there so a missing certificate never stops AdGuard from starting. The LAN resolves on port 53 and shouldn't care whether DoT works.

Then I pointed AdGuard at the files, from its web UI under Settings → Encryption. This is how it lands in `AdGuardHome.yaml`:

```text
tls:
  enabled                true
  server_name            dns.donld.me
  port_dns_over_tls      853
  port_https             0
  port_dns_over_quic     0
  certificate_path       /opt/adguardhome/tls/tls.crt
  private_key_path       /opt/adguardhome/tls/tls.key
```

HTTPS and QUIC stay at `0`. Envoy still serves the web UI, and DoT is the only encrypted protocol I want AdGuard to speak.

The last piece is the door. A `Service` of type `LoadBalancer` (k3s's built-in servicelb) opens 853 on the node's IP, and the router forwards 853 from the internet to it, as it did before:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: adguard-dot
  namespace: adguard
spec:
  type: LoadBalancer
  externalTrafficPolicy: Local
  selector:
    app: adguard
  ports:
    - { name: dns-tls, port: 853, targetPort: 853, protocol: TCP }
```

`externalTrafficPolicy: Local` is the line that fixes the query log. It tells Kubernetes to deliver the connection without rewriting the source address, so AdGuard sees each client's public IP. The namespace's `NetworkPolicy`, which works as a per-namespace firewall, needs the port open too:

```yaml
# excerpt from apps/adguard/networkpolicy.yml
ingress:
  - ports:
      - { protocol: UDP, port: 53 }
      - { protocol: TCP, port: 53 }
      - { protocol: TCP, port: 853 }
```

I gave 853 its own Service instead of adding it to `adguard-dns`. If anything ever grabs 853 on the node, only that Service fails, and the house keeps resolving on 53.

## The switch

I did it in four steps so DoT never went down:

1. Add the `Certificate` and the volume while Envoy still served 853, and wait for cert-manager to issue it.
2. Turn on encryption in AdGuard's UI, pointing at the mounted files.
3. In one commit, add the `adguard-dot` Service and delete Envoy's listener and the `TCPRoute`. Flux deletes whatever disappears from git, so I ran `flux diff kustomization` first to see what it would remove.
4. Test from outside the house: `kdig -d @dns.donld.me +tls example.com`, or turn Wi-Fi off and let Private DNS do its thing.

The query log filled with real addresses.

## The certificate that never reloads

Let's Encrypt certificates last 90 days, and cert-manager renews them 30 days early. I forced a renewal to watch AdGuard pick it up. It didn't.

Kubernetes updates a Secret volume by swapping a hidden `..data` symlink. The `tls.crt` file you see is a link that never changes, so its timestamp stays the same, and AdGuard's file watcher decides nothing happened. AdGuard would have kept serving the old certificate until it expired.

A `SIGHUP` makes AdGuard re-read its files. So a tiny sidecar sends one every day, with `shareProcessNamespace: true` on the pod so it can see AdGuard's process:

```yaml
- name: cert-reload
  image: busybox:1.38.0
  command: ["sh", "-c", "while sleep 86400; do kill -HUP $(pidof AdGuardHome); done"]
```

Finding the process took a couple of tries. busybox `pkill -x` didn't match it, and `pgrep -f` matched the sidecar's own shell. `pidof` works.

I don't trust a fix I can't see, so my uptime checker, Gatus, opens a TLS connection to `dns.donld.me:853` every five minutes and alerts when fewer than 600 hours (25 days) remain on the certificate it gets. cert-manager renews at 30 days and the sidecar reloads within one, so anything under 25 means the renewal or the reload broke.

## A month later: one profile per device

On mobile data a phone's IP keeps changing, so AdGuard can't recognize my phone by address. It has another way: **ClientIDs**. The phone connects to `<id>.dns.donld.me`, and AdGuard reads `<id>` from the hostname the client sends during the TLS handshake (the SNI).

With Envoy in front, this was impossible. Envoy finished the handshake, so AdGuard never saw the SNI. The wildcard `*.donld.me` couldn't have helped either, since a wildcard covers one label and `pixel.dns.donld.me` has two.

With TLS in AdGuard, it took three small changes on November 20. The certificate got the `*.dns.donld.me` name you saw above. Cloudflare got an `A *.dns.donld.me` record, DNS only, because `*.donld.me` stops answering for names under `dns.donld.me` once that record exists. And my phone's client in AdGuard got the ClientID next to its home addresses:

```text
clients:
  name                   phone
  ids                    192.168.1.48
                         192.168.1.49
                         pixel
  use_global_settings    true
```

On the phone, Private DNS now says `pixel.dns.donld.me`. At home and on 4G, AdGuard applies the same profile and logs the queries under the same name. Gatus checks that hostname too, so a missing name on the certificate or a missing DNS record shows up as an alert.

## What changed

- **Real client IPs** in the query log, the statistics and the rate limit.
- **One profile per device**, wherever the device is.
- **DNS no longer depends on the gateway.** Envoy lost its 853 listener, so a broken Envoy config can't take DoT down with it.

If your AdGuard Home sits behind a reverse proxy for DoT, give it its own certificate and its own port. The query log will start telling you who's asking.
