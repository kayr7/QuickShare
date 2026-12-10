# QuickShare

Let people in a lecture hall put their screen on the projector, without cables and without installing anything.

1. On the laptop that is connected to the projector, open `/host` and start a session. It shows a six-digit session code and a QR code.
2. Students open the site on their own laptop, enter the code and their name, and click **Share my screen**. The browser asks which screen, window or tab to share.
3. A live preview of their screen appears in the list on the right of your page. Click a preview and that screen fills the stage. Click another one to switch, or **Stop showing** to go back to the code.

Everyone who shares stays connected, so switching takes a fraction of a second. Previews are small and slow (about 360 lines, 5 frames a second) to keep many of them cheap; the screen on the stage is sent in full quality.

The video goes straight from the student's browser to yours (WebRTC). The server only brings the two together and never sees or stores the picture.

Keep in mind that the previews are part of the host page: if that page is on the projector, the room sees them too, just small. Hide the list with `P` if you want to decide before anything is visible; people who start sharing then show up as a small prompt with their name.

## On the host page

| Action | Mouse | Keys |
| --- | --- | --- |
| Put a screen on the stage | click its preview | `1` to `9` |
| Next / previous screen | `›` `‹` | `→` `←`, or Page Down / Page Up (what a presentation clicker sends) |
| Back to the session code | **Stop showing** | `0` |
| Hide or show previews and participants | **Participants** | `P` |
| Fullscreen | **Fullscreen** | `F` |

- **×** next to a name removes that person from the session.
- **Show new shares right away** puts the first person who shares on the stage without a click.
- Reloading the page keeps the session and its code, and the previews come back by themselves. If the host page is gone for ten minutes, the session ends.
- Up to 40 people can share at the same time.

Phones and tablets cannot share their screen from a browser. They are offered the camera instead, which is handy for showing something on paper.

## Run it locally

```sh
npm install
npm start          # http://localhost:3000, host page at /host
npm test
```

Screen sharing only works on `https://` pages, with `localhost` as the one exception. So you can try both roles on one machine, but other devices need the deployed version.

## Deploy

You need a domain with HTTPS and two things running: the app, and a TURN relay.

The relay matters. On eduroam and most campus Wi-Fi, laptops cannot open connections to each other, so a direct connection between student and projector laptop fails. The relay forwards the video in that case. Without it QuickShare will work at your desk and then show a black screen in the lecture hall.

```sh
cp .env.example .env    # set QUICKSHARE_DOMAIN and TURN_SECRET (openssl rand -hex 32)
docker compose up -d --build
```

This starts the app on `127.0.0.1:3000` and [coturn](https://github.com/coturn/coturn) on the host network.

**Firewall:** open `3478` (UDP and TCP) and `49160-49999` (UDP) for the relay.

**Behind Cloudflare or another proxy:** the website and its WebSocket work through the proxy, the relay does not. Set `TURN_HOST` in `.env` to the server's public IP address or to a DNS-only name, so browsers reach the relay directly.

**Reverse proxy:** forward the domain to port 3000, including WebSocket upgrades.

Caddy:

```
quickshare.example.org {
    reverse_proxy 127.0.0.1:3000
}
```

nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

**Check the relay before the first lecture:** set `FORCE_RELAY=1` in `.env`, restart, and share a screen between two devices. If that works, the relay works. Set it back to `0` afterwards, or leave it on if devices should never learn each other's IP address.

If the server is behind NAT, or shares a private network with the lecture hall Wi-Fi, see the comments in [`deploy/turnserver.conf`](deploy/turnserver.conf).

## Settings

Environment variables of the app (`docker-compose.yml` sets them from `.env`):

| Variable | Meaning |
| --- | --- |
| `PORT`, `BIND` | Where the app listens. Default `3000` on all interfaces. |
| `PUBLIC_URL` | Address students use, for the QR code. Taken from the request if unset. |
| `HOST_PASSWORD` | If set, starting a session needs this password. Without it anyone who finds the site can host, up to 50 open sessions per network address, and with that use your relay. |
| `STUN_URLS`, `TURN_URLS` | Comma-separated ICE server URLs handed to the browsers. |
| `TURN_SECRET` | coturn's `static-auth-secret`. Browsers get credentials that expire after a day. |
| `FORCE_RELAY` | `1` sends all video through the relay. |
| `TRUST_PROXY` | `1` when behind a reverse proxy, so limits apply per client address. |

Sessions live in memory: restarting the app ends them. A session ends after 12 hours at the latest.

## Files

- `server.js`: static files, QR code, and the WebSocket that relays signaling between host and participants.
- `public/host.*`: the projector page. `public/index.html`, `public/join.js`: the participant page.
- `deploy/turnserver.conf`: relay settings.
