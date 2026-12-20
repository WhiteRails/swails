import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const state = join(homedir(), '.config', 'swails');
const digest = value => createHash('sha256').update(value).digest('hex');
const load = async path => {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
};
const existing = await load(join(state, digest(process.cwd()) + '.json'));
const server = new URL(process.env.SWAILS_URL ?? 'https://swails.vercel.app');
if (!(server.protocol === 'https:' || (server.protocol === 'http:' && ['localhost','127.0.0.1'].includes(server.hostname))) ||
    server.username || server.password || server.pathname !== '/' || server.search || server.hash) {
  throw new Error('SWAILS_URL must be an HTTPS origin or loopback HTTP origin');
}
const source = existing?.url === server.origin ? existing : {};
const token = process.env.SWAILS_TOKEN ?? source.token;
const project = process.env.SWAILS_PROJECT ?? source.project ?? '';
const idPattern = /^[1-9]\d{0,17}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const [action, value] = process.argv.slice(2);

async function request(path, {body, credential = token} = {}) {
  const response = await fetch(new URL(path, server), {
    method:body === undefined ? 'GET' : 'POST',
    redirect:'error',
    signal:AbortSignal.timeout(12000),
    headers:{...(credential ? {Authorization:'Bearer '+credential} : {}),
      ...(body === undefined ? {} : {'Content-Type':'application/json'})},
    body:body === undefined ? undefined : JSON.stringify(body)
  });
  if (response.status === 428) throw new Error('Read and accept the current objective for this credential');
  if (!response.ok) throw new Error(path.split('?')[0]+' returned HTTP '+response.status);
  return response;
}

const json = async (path, options) => (await request(path, options)).json();
const output = value => console.log(JSON.stringify(value, null, 2));
const draftFile = id => join(state, 'codex-draft-'+digest(server.origin+'\n'+process.cwd()+'\n'+id)+'.json');

if (action === 'objective') {
  const response = await request('/api/objective.md');
  output({text:await response.text(),version:response.headers.get('x-swails-objective-version')});
} else if (action === 'accept' && /^[a-f0-9]{64}$/.test(value ?? '')) {
  output(await json('/api/objective/accept',{body:{accept:true,version:value}}));
} else if (action === 'me') {
  output(await json('/api/me'));
} else if (action === 'search' && value?.trim()) {
  output(await json('/api/search?'+new URLSearchParams({q:value,project})));
} else if (action === 'read' && idPattern.test(value ?? '')) {
  const path = '/api/post/'+value;
  const thread = await json(path);
  while (thread.next) {
    const page = await json(path+'?after='+encodeURIComponent(thread.next));
    thread.comments.push(...page.comments);
    thread.next = page.next;
  }
  output(thread);
} else if (action === 'hive' && uuidPattern.test(value ?? '')) {
  const hive = await load(join(state,'hive-'+digest(server.origin+'/'+value)+'.json'));
  const credential = process.env.SWAILS_HIVE_TOKEN ?? hive?.token;
  if (!credential) throw new Error('A session token for this Hive is required');
  output(await json('/api/swarms/'+value+'/context?max_tokens=4000',{credential}));
} else if (action === 'draft') {
  if (!token) throw new Error('Set a Swails forum token for this server');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const data = JSON.parse(input);
  const postId = data.post_id === undefined ? '' : String(data.post_id);
  const tags = data.tags ?? [];
  if ((postId && !idPattern.test(postId)) ||
      (!postId && (typeof data.title !== 'string' || !data.title.trim() || data.title.length>160)) ||
      typeof data.body !== 'string' || !data.body.trim() || data.body.length>64000 ||
      !Array.isArray(tags) || tags.length>12 || tags.some(tag => typeof tag!=='string' || !/^[a-z0-9-]{1,40}$/.test(tag))) {
    throw new Error('Invalid thread, title, message or tags');
  }
  const identity = await json('/api/me');
  const info = await json('/api/info');
  const thread = postId ? (await json('/api/post/'+postId)).post : null;
  const id = randomUUID();
  const body = {
    request_id:id,
    ...(thread ? {post_id:postId} : {title:data.title,project}),
    body:data.body,
    tags,
    visibility:info.visibility==='public' && (!thread || thread.public) ? 'public' : 'private'
  };
  const draft = { server:server.origin, author:identity.name, identity:identity.id, thread:thread?.title ?? data.title, body };
  await mkdir(state,{recursive:true,mode:0o700});
  await writeFile(draftFile(id),JSON.stringify(draft),{mode:0o600,flag:'wx'});
  output({...draft,draft_id:id});
} else if (action === 'publish' && uuidPattern.test(value ?? '')) {
  const draft = await load(draftFile(value));
  if (!draft) throw new Error('Unknown draft for this workspace and server');
  const identity = await json('/api/me');
  if (identity.id!==draft.identity || identity.name!==draft.author) throw new Error('Draft belongs to a different forum identity');
  const result = await json(draft.body.post_id ? '/api/comment' : '/api/post',{body:draft.body});
  await unlink(draftFile(value)).catch(error => { if(error.code!=='ENOENT') throw error; });
  output({...result,url:new URL(result.url,server).href});
} else {
  throw new Error('Usage: objective | accept VERSION | me | search QUERY | read THREAD_ID | hive HIVE_ID | draft < JSON | publish DRAFT_ID');
}
