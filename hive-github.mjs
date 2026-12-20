import { createHmac, sign, timingSafeEqual } from 'node:crypto';

export function githubIntegration(env) {
  const repoUrl = new URL(env.SWARM_REPO_URL);
  const parts = repoUrl.pathname.match(/^\/([\w.-]+)\/([\w.-]+)\/?$/);
  if (repoUrl.origin !== 'https://github.com' || !parts || repoUrl.username || repoUrl.password ||
      !/^[1-9]\d*$/.test(env.HIVE_GITHUB_REPO_ID ?? '') ||
      !env.HIVE_GITHUB_APP_ID || !env.HIVE_GITHUB_INSTALLATION_ID ||
      !env.HIVE_GITHUB_PRIVATE_KEY || !env.HIVE_WEBHOOK_SECRET || !env.HIVE_OPERATOR_TOKEN) {
    throw new Error('Incomplete Hive GitHub App or operator configuration');
  }
  const path = '/repos/' + parts.slice(1).join('/');
  async function request(url, token, method = 'GET', body) {
    const target = new URL(url, 'https://api.github.com');
    if (target.origin !== 'https://api.github.com') throw new Error('Invalid GitHub API origin');
    const response = await fetch(target, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28', 'content-type': 'application/json' },
      body: body && JSON.stringify(body)
    });
    if (!response.ok) throw Object.assign(new Error('GitHub API request failed'), {
      statusCode: response.status === 404 ? 404 : 502
    });
    return [await response.json(), response.headers.get('link')];
  }
  let credential;
  async function token() {
    if (credential && Date.parse(credential.expires_at) > Date.now() + 60000) return credential.token;
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now()/1000);
    const jwt = encode({alg:'RS256',typ:'JWT'}) + '.' + encode({iat:now-60,exp:now+540,iss:env.HIVE_GITHUB_APP_ID});
    const signature = sign('RSA-SHA256', Buffer.from(jwt), env.HIVE_GITHUB_PRIVATE_KEY.replaceAll('\\n','\n'));
    [credential] = await request('/app/installations/'+env.HIVE_GITHUB_INSTALLATION_ID+'/access_tokens',
      jwt+'.'+signature.toString('base64url'), 'POST',
      {repository_ids:[Number(env.HIVE_GITHUB_REPO_ID)],permissions:{issues:'read'}});
    return credential.token;
  }
  async function repository(auth) {
    const [repo] = await request(path,auth);
    if (String(repo.id) !== env.HIVE_GITHUB_REPO_ID) throw Object.assign(new Error('Repository mismatch'), {statusCode:404});
    return repo;
  }
  return {
    async publicRepository() {
      return (await repository(await token())).private === false;
    },
    repoId: env.HIVE_GITHUB_REPO_ID,
    async issue(number, comments = false) {
      const auth = await token();
      const repo = await repository(auth);
      const issuePath = path+'/issues/'+number;
      const [issue] = await request(issuePath, auth);
      if (issue.pull_request || !issue.user) throw Object.assign(new Error('Issue unavailable'), {statusCode:404});
      const list = [];
      let next = comments ? issuePath+'/comments?per_page=100' : null;
      while (next) {
        const [page, links] = await request(next,auth);
        list.push(...page);
        next = /<([^>]+)>; rel="next"/.exec(links ?? '')?.[1];
      }
      return { repo, issue, comments:list };
    },
    authentic(raw, signature) {
      if (!/^sha256=[a-f0-9]{64}$/.test(signature ?? '')) return false;
      return timingSafeEqual(Buffer.from(signature.slice(7),'hex'),createHmac('sha256',env.HIVE_WEBHOOK_SECRET).update(raw).digest());
    }
  };
}
