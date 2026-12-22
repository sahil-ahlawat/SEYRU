# Seyru Web preview

This companion links an unlocked, verified Standard chat to https://seyru.varjiis.com for up to 15 minutes. It requires the matching Android or iOS app. Use synthetic data during testing. Calls, media, offline messages, viewer checks, High and Maximum are phone-only. The browser never receives a native identity key or a route capability.

## Link a browser

1. Install from the browser menu or Safari's Share menu before linking. Select **Link my phone**.
2. Scan the QR with your phone camera. Check the exact domain. Copy the code from the phone browser. It contains a public key and a random room identifier. The code expires after 90 seconds.
3. In the unlocked app open a verified Standard conversation, tap **Link browser**, paste the code and choose **Compare codes**.
4. Compare all eight characters on both screens. Only approve on your own browser if they match. Never approve codes sent by someone else.
5. The browser displays up to ten available text previews of 160 characters each. Draft text on the web, review it on the phone, and tap Send on the phone. A draft acknowledgement does not mean delivery to a recipient.
6. End the link before leaving. Leaving the chat or locking the app disconnects. The browser clears its view when hidden after approval. Screenshots and copies remain possible.

## Rollout

Build the Go service and the mobile apps from the same revision. Run the project CI checks and node --test e2e/companion.test.mjs. The server embeds assets from server/internal/api/web. No new VM, Node daemon or database is needed. The separate WebSocket is used only during an active link. A browser session cannot create native routes or bypass device attestation.

The existing API VM serves ACME webroot challenges at /var/www/certbot. Confirm A and any AAAA records point there. Before enabling the new HTTPS server block, issue the certificate on that VM with the existing Certbot account.

    sudo certbot certonly --webroot -w /var/www/certbot -d seyru.varjiis.com --email seyru@varjiis.com --non-interactive --keep-until-expiring

Deploy API and Nginx using the existing workflow. Run nginx -t before reload. Confirm HTTPS for the manifest, JavaScript, worker and PNG icons. Confirm /admin, /v1/routes and all other API paths except /v1/web-link are inaccessible on the web host. Verify the API host still serves health and native traffic. Check certificate renewal and reload. Roll back the web vhost and API together if needed.

## Verification boundaries

Test both platforms with two physical devices before sensitive use. Verify rejection of mismatched codes, refusal for blocked or changed contacts, timeout, replay, loss of network, background lock, clearing on unlink, and draft review. The server sees IPs and pairing timing. The relay is an unauthenticated, capacity-limited meeting point. A room identifier alone grants no chat access. A malicious site update or compromised browser can read displayed data. This new linking protocol needs independent review. It is not a Signal multi-device implementation.
