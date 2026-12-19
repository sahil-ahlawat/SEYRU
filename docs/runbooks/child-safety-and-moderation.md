# Seyru • Safety, Child Protection & Moderation Runbook (S05)

## 1. Preventive Architecture
- Invitation-only one-to-one routes; no public directory, search, group feeds, or random matching.
- Terms acceptance (`P01`) required before creating invitations or sending messages.
- Local safety controls (`P08`): instant contact block (stops traffic/calls immediately; unblocking requires fresh trust/re-pairing), local clear, and remove.

## 2. Explicit Reporting Workflow
- Users report from Contact Details (`P08`) with explicit preview and consent (`S05`).
- No silent background forwarding of decrypted messages. Disappeared or read-cleared items are **never** secretly retained for moderation.
- Reports are isolated in `report_cases` (`server/migrations/001_initial.up.sql`) with:
  - Opaque `reportId` and high-entropy `statusToken` (stored as HMAC digest).
  - Explicit `authorizedPreview` and `deliveryIds` supplied by the reporter.
  - Mandatory deletion deadline (`delete_after_utc`, default `90` days unless legal hold requires extension).
  - Append-only `report_audit_log` tracking actor and status transitions.

## 3. Least-Privilege Moderation Tooling
- Admin endpoints (`/admin/v1/reports`, `/admin/v1/reports/{reportId}/decision`) bind exclusively to `SEYRU_ADMIN_ADDR` (`127.0.0.1:9443`), inaccessible from the public internet or Caddy proxy.
- Trained human moderators review open cases via SSH tunnel / localhost admin CLI, record decisions (`reviewing`, `actioned`, `dismissed`, `appealed`), and optionally revoke abusive routes (`revokeRoute: true`).
- **CSAM / Child Safety Escalation:** Any confirmed child sexual abuse or exploitation material in user-submitted report evidence triggers immediate route revocation, preservation under applicable legal mandate (NCMEC / local authority reporting), and escalation to the designated safety contact (`seyru@varjiis.com` / `{SAFETY}` in `store/web/safety.html`).
- **Appeals:** Users may submit an appeal referencing their `reportId` and `statusToken` to `seyru@varjiis.com` (also configurable in `store/operator.example.json`).
