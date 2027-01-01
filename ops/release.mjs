import { setTimeout as wait } from 'node:timers/promises';
import { origins, smoke } from './smoke.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const deployPattern = /^dep-[a-z0-9]+$/;
const pending = new Set(['created', 'queued', 'build_in_progress', 'pre_deploy_in_progress', 'update_in_progress']);

async function render(path, commitId) {
  // Never retry a POST on an ambiguous outcome. Check the dashboard first.
  const response = await fetch('https://api.render.com/v1/services/' + path, {
    method: commitId ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + process.env.RENDER_API_KEY,
      'Content-Type': 'application/json',
    },
    redirect: 'error', signal: AbortSignal.timeout(20000),
    body: commitId ? JSON.stringify({ commitId }) : undefined,
  });
  if (!response.ok) throw new Error('Render HTTP ' + response.status + '. Check the deploy history.');
  return response.json();
}

export async function release(target, env, api = render, probe = smoke, sleep = wait) {
  const { GITHUB_SHA: sha, STAGING_ID: staging, PRODUCTION_ID: production } = env;
  if (!['staging', 'production'].includes(target) || env.GITHUB_REF !== 'refs/heads/main' ||
      !shaPattern.test(sha) || env.MAIN_SHA !== sha || !env.RENDER_API_KEY ||
      !/^srv-[a-z0-9]+$/.test(staging)) throw new Error('Missing settings or stale main commit');

  const id = target === 'production' ? production : staging;
  async function checkService(serviceId, stage) {
    const service = await api(serviceId);
    if (service.id !== serviceId || service.branch !== 'main' || service.rootDir !== 'backend' ||
        service.repo !== 'https://github.com/' + env.GITHUB_REPOSITORY ||
        service.serviceDetails?.url !== origins[stage] || service.autoDeployTrigger !== 'off' ||
        service.serviceDetails.healthCheckPath !== '/api/ready') {
      throw new Error('Check Render service, repository, health path and auto-deploy settings');
    }
  }
  async function live(serviceId) {
    const rows = await api(serviceId + '/deploys?status=live&limit=2');
    const deploy = rows[0]?.deploy;
    if (rows.length !== 1 || deploy?.status !== 'live' || !shaPattern.test(deploy.commit?.id) ||
        !deployPattern.test(deploy.id)) throw new Error('No unambiguous rollback target');
    return deploy;
  }

  if (target === 'production') {
    if (!/^srv-[a-z0-9]+$/.test(production) || staging === production || env.APPROVED_SHA !== sha) {
      throw new Error('Production requires separate services and explicit approval for this commit');
    }
    await checkService(staging, 'staging');
    if ((await live(staging)).commit.id !== sha) throw new Error('Staging changed since verification');
    await probe('staging');
  }
  await checkService(id, target);
  const previous = await live(id);
  console.log('Previous live release', target, previous.id, previous.commit.id);
  if (previous.commit.id !== sha) {
    const deploy = await api(id + '/deploys', sha);
    if (!deployPattern.test(deploy.id)) throw new Error('Missing Render deployment ID');
    console.log('Waiting for', target, deploy.id);
    for (let attempt = 0; attempt < 80; attempt++) {
      await sleep(10000);
      const current = await api(id + '/deploys/' + deploy.id);
      if (current.id !== deploy.id) throw new Error('Unexpected deploy ID');
      if (current.status === 'live') break;
      if (!pending.has(current.status)) throw new Error('Render deployment stopped. Check Render logs.');
      if (attempt === 79) throw new Error('Render deploy timed out. Check its status before retrying.');
    }
    const active = await live(id);
    if (active.id !== deploy.id || active.commit.id !== sha) throw new Error('Wrong release is live');
  }
  await probe(target);
}

if (import.meta.main) await release(process.argv[2], process.env);
