/**
 * Deployment Gate, Bootstrap Dry-Run & Workflow Safety Tests
 * Exercises scripts/oci/deploy-gate.sh across false, true, missing, invalid, wrong branch,
 * fork PR, confirmed dispatch, and unconfirmed dispatch, plus bootstrap --dry-run & receiver syntax.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const gateScript = path.join(repoRoot, 'scripts', 'oci', 'deploy-gate.sh');

function evalGate(envOverrides) {
  return execFileSync('bash', [gateScript], {
    env: { PATH: process.env.PATH, ...envOverrides },
    encoding: 'utf8',
  }).trim();
}

test('deploy-gate.sh enforces strict trusted main & secret gates', () => {
  assert.equal(
    evalGate({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', AUTO_DEPLOY: 'false' }),
    'skip',
  );
  assert.equal(
    evalGate({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', AUTO_DEPLOY: 'true' }),
    'deploy',
  );
  assert.equal(
    evalGate({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }),
    'skip',
  );
  assert.equal(
    evalGate({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', AUTO_DEPLOY: 'TRUE' }),
    'skip',
  );
  assert.equal(
    evalGate({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feature', AUTO_DEPLOY: 'true' }),
    'skip',
  );
  assert.equal(
    evalGate({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      AUTO_DEPLOY: 'true',
      IS_FORK_PR: 'true',
    }),
    'skip',
  );
  assert.equal(
    evalGate({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      AUTO_DEPLOY: 'false',
      CONFIRM: 'true',
    }),
    'deploy',
  );
  assert.equal(
    evalGate({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      AUTO_DEPLOY: 'true',
      CONFIRM: 'false',
    }),
    'skip',
  );
});

test('bootstrap.sh --dry-run validates public key fixtures without remote connections', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seyru-boot-dry-'));
  try {
    const apiPub = path.join(tmpDir, 'api.pub');
    const turnPub = path.join(tmpDir, 'turn.pub');
    fs.writeFileSync(apiPub, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockApiDeployPublicKeyFixture00000001\n');
    fs.writeFileSync(turnPub, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockTurnDeployPublicKeyFixture0000002\n');

    const out = execFileSync(
      'bash',
      [
        path.join(repoRoot, 'scripts', 'oci', 'bootstrap.sh'),
        '--dry-run',
        '--api-pubkey-file',
        apiPub,
        '--turn-pubkey-file',
        turnPub,
        '--acme-email',
        'ops@example.invalid',
      ],
      { encoding: 'utf8' },
    );
    assert.ok(out.includes('[DRY-RUN] Validated inputs.'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deploy.yml uses exclusively the five authorized secrets and zero vars/environments', () => {
  const wf = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'deploy.yml'), 'utf8');
  assert.equal(wf.includes('vars.'), false, 'Must never reference vars.*');
  assert.equal(/^\s*environment:/m.test(wf), false, 'Must never use GitHub Environments');
  assert.equal(wf.includes('pull_request_target'), false);
  assert.equal(wf.includes('infra/known_hosts'), false, 'Must not depend on committed infra/known_hosts');
  assert.ok(wf.includes('-o StrictHostKeyChecking=accept-new'), 'Must configure accept-new host key checking');
  assert.ok(wf.includes('-o UserKnownHostsFile=$RUNNER_TEMP/seyru_known_hosts'), 'Must use job-scoped temp known_hosts');
  assert.ok(wf.includes('-o IdentitiesOnly=yes'), 'Must enforce IdentitiesOnly=yes');
  assert.ok(wf.includes('-o BatchMode=yes'), 'Must enforce BatchMode=yes');

  const secretMatches = [...wf.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  const allowed = new Set(['API_DOMAIN', 'API_SSH_KEY', 'TURN_DOMAIN', 'TURN_SSH_KEY', 'AUTO_DEPLOY']);
  for (const s of secretMatches) {
    assert.ok(allowed.has(s), `Unexpected secret referenced: ${s}`);
  }
});

test('bootstrap.sh, nginx config, and verify.sh enforce ACME webroot order, SSH safety, and pre/post sequencing', () => {
  const boot = fs.readFileSync(path.join(repoRoot, 'scripts', 'oci', 'bootstrap.sh'), 'utf8');
  assert.ok(boot.includes('EXISTING_API_TURN'), 'Must reconcile existing API TURN secret');
  assert.ok(boot.includes('EXISTING_TURN_VM'), 'Must reconcile existing TURN VM secret');
  assert.ok(boot.includes('10-seyru-hardening.conf'), 'Must win OpenSSH first-match precedence');
  assert.ok(boot.includes('SSH_RULE_ADDED'), 'Must guard against UFW SSH lockout');
  assert.ok(boot.includes('-o seyru -g seyru /var/lib/seyru'), 'Must grant seyru write access to DB/blob dir');
  assert.equal(/bash -s --[^\n]*(CAP_HMAC_HEX|TURN_SECRET_HEX)/.test(boot), false, 'Secrets must never pass as CLI arguments');
  assert.ok(boot.includes('/run/seyru-boot/secrets.env'), 'Secrets must transfer over SSH stdin');
  assert.ok(boot.includes('seyru-pre-migration-'), 'Must back up legacy Nginx/WordPress before disabling');
  assert.ok(boot.includes('SEYRU_TURN_TLS_PORT=443'), 'Must configure TURNS on TCP 443');
  assert.ok(boot.includes("ufw allow 443/tcp comment 'coturn TURNS TLS'"), 'Must allow TCP 443 on TURN VM');

  const acmeIdx = boot.indexOf('seyru-acme-bootstrap.conf');
  const certIdx = boot.indexOf('certbot certonly --webroot');
  assert.ok(acmeIdx > 0 && certIdx > acmeIdx, 'Nginx ACME webroot must be configured before certbot');

  const ngx = fs.readFileSync(path.join(repoRoot, 'infra', 'oci', 'nginx', 'seyruu-api.conf'), 'utf8');
  assert.equal(ngx.includes('ssl_reject_handshake'), false, 'Avoid Nginx >=1.19.4-only directive for Ubuntu LTS');

  const ver = fs.readFileSync(path.join(repoRoot, 'scripts', 'oci', 'verify.sh'), 'utf8');
  assert.ok(ver.includes('--pre-deploy') && ver.includes('--post-deploy'));
});

test('all GitHub Actions workflow pins match 40-hex SHAs with release tags and zero internal inconsistencies', () => {
  const out = execFileSync('python3', [path.join(repoRoot, 'scripts', 'verify-action-pins.py')], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.ok(out.includes('Offline workflow pin audit OK'));

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'mobile', 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['react-native-svg'], '15.12.1', 'react-native-svg must stay pinned <= 15.12.1 for RN 0.76');
  const depBot = fs.readFileSync(path.join(repoRoot, '.github', 'dependabot.yml'), 'utf8');
  assert.ok(depBot.includes('react-native-svg') && depBot.includes('>= 15.13.0'));
});
