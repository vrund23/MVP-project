import { setTimeout as wait } from 'node:timers/promises';
import { origins, smoke } from './smoke.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const deployPattern = /^dep-[a-z0-9]+$/;
const pending = new Set(['created', 'queued', 'build_in_progress', 'pre_deploy_in_progress', 'update_in_progress']);

// Render's hook is a bearer secret. Reject the wrong service and never log the URL.
function deploymentUrl(raw, serviceId, sha) {
  const prefix = 'https://api.render.com/deploy/' + serviceId + '?key=';
  if (!raw?.startsWith(prefix) || !/^[A-Za-z0-9._~%-]+$/.test(raw.slice(prefix.length))) {
    throw new Error('Check RENDER_DEPLOY_HOOK_URL for this service');
  }
  return raw + '&ref=' + sha;
}

async function trigger(request, url) {
  // Never retry an ambiguous POST or expose a request URL in a network error.
  let response;
  try {
    response = await request(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new Error('Unknown deploy outcome. Check Render before retrying.');
  }
  if (response.status === 202) throw new Error('Deploy queued without an ID. Check Render before retrying.');
  if (response.status !== 200) throw new Error('Deploy hook HTTP ' + response.status + '. Check Render.');
  const body = await response.json().catch(() => null);
  const id = body?.deploy?.id;
  if (!deployPattern.test(id)) throw new Error('Missing Render deployment ID. Check Render before retrying.');
  return id;
}

export async function release(target, env, request = fetch, probe = smoke, sleep = wait) {
  const { GITHUB_SHA: sha, STAGING_ID: staging, PRODUCTION_ID: production } = env;
  if (!['staging', 'production'].includes(target) || env.GITHUB_REF !== 'refs/heads/main' ||
      !shaPattern.test(sha) || env.MAIN_SHA !== sha || !env.RENDER_API_KEY ||
      !/^srv-[a-z0-9]+$/.test(staging)) throw new Error('Missing settings or stale main commit');

  const id = target === 'production' ? production : staging;
  async function api(path) {
    const response = await request('https://api.render.com/v1/services/' + path, {
      method: 'GET', headers: { Authorization: 'Bearer ' + env.RENDER_API_KEY },
      redirect: 'error', signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error('Render read HTTP ' + response.status + '. Check service and deploy access.');
    return response.json();
  }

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
  const hook = deploymentUrl(env.RENDER_DEPLOY_HOOK_URL, id, sha);
  await checkService(id, target);
  const previous = await live(id);
  console.log('Previous live release', target, previous.id, previous.commit.id);
  if (previous.commit.id !== sha) {
    const deployId = await trigger(request, hook);
    console.log('Waiting for', target, deployId);
    for (let attempt = 0; attempt < 80; attempt++) {
      await sleep(10000);
      const current = await api(id + '/deploys/' + deployId);
      if (current.id !== deployId) throw new Error('Unexpected deploy ID');
      if (current.status === 'live') break;
      if (!pending.has(current.status)) throw new Error('Render deployment stopped. Check Render logs.');
      if (attempt === 79) throw new Error('Render deploy timed out. Check its status before retrying.');
    }
    const active = await live(id);
    if (active.id !== deployId || active.commit.id !== sha) throw new Error('Wrong release is live');
  }
  await probe(target);
}

if (import.meta.main) await release(process.argv[2], process.env);
