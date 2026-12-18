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

  const secretMatches = [...wf.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  const allowed = new Set(['API_DOMAIN', 'API_SSH_KEY', 'TURN_DOMAIN', 'TURN_SSH_KEY', 'AUTO_DEPLOY']);
  for (const s of secretMatches) {
    assert.ok(allowed.has(s), `Unexpected secret referenced: ${s}`);
  }
});
