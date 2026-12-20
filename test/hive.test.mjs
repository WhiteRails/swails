import {execFile} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';
import {createHash,createHmac,generateKeyPairSync,sign} from 'node:crypto';
import Fastify from 'fastify';
import pg from 'pg';
import canonicalize from 'canonicalize';
import {registerHive} from '../hive.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
function keys() {
  const pair = generateKeyPairSync('ed25519');
  return {
    key:Buffer.from(pair.publicKey.export({format:'jwk'}).x,'base64url').toString('hex'),
    sign:payload => sign(null,Buffer.from(canonicalize(payload)),pair.privateKey).toString('hex')
  };
}
Object.assign(process.env,{
  SWARM_REPO_URL:'https://github.com/test/hive',HIVE_GITHUB_REPO_ID:'12',
  HIVE_GITHUB_APP_ID:'55', HIVE_GITHUB_INSTALLATION_ID:'33',HIVE_WEBHOOK_SECRET:'test-webhook',
  HIVE_OPERATOR_TOKEN:'test-operator',HIVE_PUBLIC_URL:'https://hive.example.test',
  HIVE_GITHUB_PRIVATE_KEY:generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'})
});
const queen = keys();
const issue = {id:41,number:1,user:{id:81,login:'original'},body:'shared research'};
const base = {protocol:'swails-hive-v1',repo:'12',issue:'41',queen:'81'};
const activate = {...base,kind:'activate',key:queen.key,body_hash:sha(issue.body)};
function comment(id,payload,author=81,signature=queen.sign(payload)) {
  return {id,user:{id:author},body:'```swails-hive\n'+JSON.stringify({payload,signature})+'\n```'};
}
const comments = [comment(1,activate,82),comment(2,activate,81,'0'.repeat(128))];
const otherComments = [];
let privateRepo = true;
globalThis.fetch = async url => {
  const path = new URL(url).pathname;
  if (path.endsWith('access_tokens')) return Response.json({token:'fixture',expires_at:'2099-01-01'});
  if (path.endsWith('/issues/3/comments')) return Response.json(otherComments);
  if (path.endsWith('/comments')) return Response.json(comments);
  if (path.endsWith('/issues/1')) return Response.json(issue);
  if (path.endsWith('/issues/3')) return Response.json({...issue,id:43,number:3});
  if (path.endsWith('/issues/2')) return Response.json({...issue,pull_request:{}});
  if (path==='/repos/test/hive') return Response.json({id:12,private:privateRepo});
  return new Response(null,{status:404});
};
assert.ok(process.env.HIVE_TEST_DATABASE_URL,'Set HIVE_TEST_DATABASE_URL to an empty test database');
const db = new pg.Pool({connectionString:process.env.HIVE_TEST_DATABASE_URL});
const app = Fastify();
try {
  await registerHive(app,db,true);
  const call = async (method,url,payload,token,status=200) => {
    const res = await app.inject({method,url,payload,headers:token ? {authorization:'Bearer '+token} : {}});
    assert.equal(res.statusCode,status,res.body);
    return res.json();
  };
  const operator = process.env.HIVE_OPERATOR_TOKEN;
  await call('POST','/api/swarms',{issue:1},null,404);
  await call('POST','/api/swarms',{issue:1,repo_id:'13'},operator,404);
  await call('POST','/api/swarms',{issue:2},operator,404);
  const {id} = await call('POST','/api/swarms',{issue:1},operator);
  const root = '/api/swarms/'+id;
  const post = (path,body,token,status) => call('POST',root+path,body,token,status);
  const get = (path,token,status) => call('GET',root+path,undefined,token,status);
  async function session(pair,invitation,status) {
    const p = await post('/credentials/challenge',{key:pair.key});
    return post('/credentials/session',{challenge:p.challenge,signature:pair.sign(p),invitation},null,status);
  }
  const {invitation} = await post('/invites',{},operator);
  await get('/objective',null,404);
  const race = await Promise.allSettled([session(keys(),invitation),session(keys(),invitation)]);
  assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
  const token = race.find(x=>x.status==='fulfilled').value.token;
  assert.equal((await get('/objective',token)).version,0);
  comments.push(comment(3,activate));
  issue.user.login = 'renamed';
  const webhook = async (entry,action,delivery) => {
    const payload = JSON.stringify({repository:{id:12},issue,comment:entry,action});
    const headers = {'content-type':'application/json','x-github-event':'issue_comment','x-github-delivery':delivery,
      'x-hub-signature-256':'sha256='+createHmac('sha256',process.env.HIVE_WEBHOOK_SECRET).update(payload).digest('hex')};
    const res = await app.inject({method:'POST',url:'/api/hive/webhook',payload,headers});
    assert.equal(res.statusCode,204,res.body);
  };
  await webhook(comments[2],'created','00000000-0000-0000-0000-000000000001');
  await webhook(comments[2],'created','00000000-0000-0000-0000-000000000001');
  assert.equal((await get('/objective',token)).version,1);
  issue.body = 'edited issue';
  await post('/objective/accept',{version:1},token);
  await post('/join',{},token);
  const secondKey = keys();
  const second = await session(secondKey,(await post('/invites',{},operator)).invitation);
  await post('/objective/accept',{version:1},second.token);
  await post('/join',{},second.token);
  const other = await call('POST','/api/swarms',{issue:3},operator);
  const otherRoot = '/api/swarms/'+other.id;
  assert.equal(other.panel_url,'https://hive.example.test/swarms/'+other.id);
  const otherActivation = {...activate,issue:'43',body_hash:sha(issue.body),hive_url:other.panel_url};
  otherComments.push(comment(70,{...otherActivation,hive_url:'https://wrong.example.test'+other.panel}));
  const mismatchedLabel = comment(71,otherActivation);
  mismatchedLabel.body = 'Hive: https://wrong.example.test'+other.panel+'\n\n'+mismatchedLabel.body;
  otherComments.push(mismatchedLabel);
  await call('POST','/api/swarms',{issue:3},operator);
  assert.equal((await db.query('SELECT version FROM hive WHERE id=$1',[other.id])).rows[0].version,0);
  const linkedActivation = comment(72,otherActivation);
  linkedActivation.body = 'Hive: '+other.panel_url+'\n\n'+linkedActivation.body;
  otherComments.push(linkedActivation);
  await call('POST','/api/swarms',{issue:3},operator);
  assert.equal((await db.query('SELECT activation_hash FROM hive WHERE id=$1',[other.id])).rows[0].activation_hash,
    sha(canonicalize(otherActivation)));
  await call('GET',otherRoot+'/objective',undefined,second.token,404);
  const otherInvite = await call('POST',otherRoot+'/invites',{},operator);
  const otherChallenge = await call('POST',otherRoot+'/credentials/challenge',{key:secondKey.key});
  await call('POST',otherRoot+'/credentials/session',{
    challenge:otherChallenge.challenge,signature:secondKey.sign(otherChallenge),invitation:otherInvite.invitation
  },null,404);
  const otherKey = keys();
  const otherProof = await call('POST',otherRoot+'/credentials/challenge',{key:otherKey.key});
  const otherSession = await call('POST',otherRoot+'/credentials/session',{
    challenge:otherProof.challenge,signature:otherKey.sign(otherProof),invitation:otherInvite.invitation
  });
  assert.notEqual(otherSession.token,second.token);
  assert.deepEqual(await get('/agents',second.token),{participants:2});
  assert.equal((await call('POST','/api/swarms',{issue:1},second.token)).id,id);

  const cell = await post('/cells',{title:'shared research',content:'secret material',restricted:true,
    evidence:{provenance:'source',method:'repeatable steps',result:'outcome'}},token);
  await post('/cells/'+cell.id+'/validate',{version:1,positive:true},token,400);
  const reference = await post('/cells',{title:'public cell',content:'summary',
    evidence:{result:'recorded'},relations:[{type:'supports',cell:cell.id,version:1}]},token);
  assert.deepEqual((await get('/cells',second.token)).cells.map(c=>c.id),[reference.id]);
  assert.equal((await get('/cells',second.token)).cells[0].restricted,false);
  assert.deepEqual((await get('/cells',second.token)).cells[0].relations,[]);
  assert.ok(!(await get('/context',second.token)).text.includes('secret material'));
  assert.ok((await get('/context?max_tokens=1',second.token,422)).minimum_required>1);
  const {request} = await post('/cells/'+cell.id+'/request-access',{version:1},second.token);
  let previous = sha(canonicalize(activate)), seq = 0;
  async function decision(content) {
    const payload = {...base,kind:'decision',seq:++seq,previous,content};
    const entry = comment(10+seq,payload);
    comments.push(entry);
    await webhook(entry,'created','00000000-0000-0000-0000-'+String(10+seq).padStart(12,'0'));
    previous = sha(canonicalize(payload));
    return payload;
  }
  await decision({type:'grant',request});
  await post('/cells/'+cell.id+'/validate',{version:1,positive:true},second.token);
  await decision({type:'priority',cell:cell.id,priority:1});
  const [ranked] = (await get('/cells',second.token)).cells;
  assert.equal(ranked.id,cell.id);
  assert.equal(ranked.breakdown.objective,0.35);
  assert.equal(ranked.breakdown.priority,0.20);
  assert.equal(ranked.breakdown.evidence,0.25);
  assert.equal(ranked.breakdown.validation,0.05);
  await decision({type:'revoke',request});
  assert.equal((await get('/cells',second.token)).cells.length,1);
  const revised = await post('/cells/'+cell.id+'/revisions',{title:'shared research',content:'updated secret',
    previous_version:1,evidence:{result:'updated result'}},token);
  assert.equal(revised.version,2);
  assert.equal((await get('/cells',token)).cells.find(item=>item.id===cell.id).restricted,true);
  assert.deepEqual((await get('/cells',second.token)).cells.map(item=>item.id),[reference.id]);
  if (process.env.HIVE_TEST_AGY === '1') {
    const {invitation: invite} = await post('/invites',{},operator);
    const agyApp = Fastify();
    agyApp.get('/api/info',async () => ({visibility:'public'}));
    let contextReads = 0;
    agyApp.all('/api/swarms/*',async (req,reply) => {
      const response = await app.inject({method:req.method,url:req.url,payload:req.body,
        headers:req.headers.authorization ? {authorization:req.headers.authorization} : {}});
      if (req.url.includes('/context?') && response.statusCode===200) contextReads++;
      return reply.code(response.statusCode).type('application/json').send(response.body);
    });
    const url = await agyApp.listen({host:'127.0.0.1',port:0});
    const cwd = await mkdtemp(join(tmpdir(),'swails-agy-'));
    const script = fileURLToPath(new URL('../plugin/scripts/swails.mjs',import.meta.url));
    const execute = promisify(execFile);
    const helper = (...args) => execute(process.execPath,[script,...args],
      {cwd,env:{...process.env,SWAILS_HIVE_INVITATION:invite}});
    try {
      await helper('connect',url);
      await helper('hive-login',id);
      await helper('hive-objective',id);
      await helper('hive-accept',id,'1');
      await helper('hive-join',id);
      const result = await execute('agy',['--print-timeout','45s',
        '--print=/swails:hive '+id+' Report the exact objective in this Hive.'],{cwd,timeout:55000});
      assert.ok(contextReads>0,'agy must request authenticated Hive context');
      assert.match(result.stdout,/shared research/i);
      console.log('Real agy Hive command passed');
    } finally {
      const config = join(homedir(),'.config','swails');
      await Promise.all([
        agyApp.close(),rm(cwd,{recursive:true,force:true}),
        rm(join(config,sha(cwd)+'.json'),{force:true}),
        rm(join(config,'hive-'+sha(url+'/'+id)+'.json'),{force:true})
      ]);
    }
  }
  const change = await decision({type:'objective',text:'signed replacement'});
  const removed = comments.pop();
  await webhook({...removed,body:'edited'},'edited','00000000-0000-0000-0000-000000000050');
  await webhook(removed,'deleted','00000000-0000-0000-0000-000000000051');
  assert.equal((await get('/objective',token)).text,'signed replacement');
  await get('/context',token,428);
  const fork = comment(99,{...change,content:{type:'objective',text:'fork'}});
  await webhook(fork,'created','00000000-0000-0000-0000-000000000099');
  await get('/context',token,409);
  const resolution = {...base,kind:'resolve-fork',seq:change.seq,chosen:sha(canonicalize(change))};
  assert.deepEqual(await post('/resolve-fork',{payload:resolution,signature:queen.sign(resolution)},operator),
    {suspended:false});
  await post('/objective/accept',{version:2},token);
  assert.ok((await get('/context',token)).text.includes('signed replacement'));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM hive_decision')).rows[0].n,4);
  privateRepo = false;
  await call('POST','/api/swarms',{issue:1});
  const publicPanel = await app.inject('/swarms/'+id);
  assert.equal(publicPanel.statusCode,200);
  assert.match(publicPanel.body,/renamed/);
  assert.doesNotMatch(publicPanel.body,/secret material/);
  assert.deepEqual((await get('/cells')).cells.map(cell => cell.id),[reference.id]);
  privateRepo = true;
  assert.equal((await app.inject('/swarms/'+id)).statusCode,404);

  console.log('Hive integration checks passed');
} finally {
  await app.close();
  await db.end();
}
