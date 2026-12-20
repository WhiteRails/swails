import { createHash, createPublicKey, randomBytes, verify, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import canonicalize from 'canonicalize';
import { getEncoding } from 'js-tiktoken';
import { githubIntegration } from './hive-github.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const fail = (statusCode,message) => Object.assign(new Error(message),{statusCode});
const missing = () => fail(404,'Hive resource unavailable');
const validText = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0');
const base = hive => ({protocol:'swails-hive-v1', repo:hive.repo, issue:hive.issue, queen:hive.queen});
const bearer = req => /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
const escape = str => str.replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));

function signed(key, payload, signature) {
  if (!digest.test(key ?? '') || !/^[a-f0-9]{128}$/.test(signature ?? '')) return false;
  const publicKey = createPublicKey({key:{kty:'OKP',crv:'Ed25519',x:Buffer.from(key,'hex').toString('base64url')},format:'jwk'});
  return verify(null,Buffer.from(canonicalize(payload)),publicKey,Buffer.from(signature,'hex'));
}

export async function registerHive(app, db, sitePublic) {
  const github = githubIntegration(process.env);
  const publicUrl = new URL(process.env.HIVE_PUBLIC_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? 'https://'+process.env.VERCEL_PROJECT_PRODUCTION_URL
    : 'http://127.0.0.1:'+(process.env.PORT ?? 3000)));
  if ((publicUrl.protocol !== 'https:' && !(publicUrl.protocol === 'http:' && ['localhost','127.0.0.1'].includes(publicUrl.hostname))) ||
      publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
    throw new Error('HIVE_PUBLIC_URL must be an HTTPS origin or loopback HTTP origin');
  }
  function destination(id) {
    const panel = '/swarms/'+id;
    return {id,panel,panel_url:new URL(panel,publicUrl).href};
  }

  const encode = getEncoding('cl100k_base');
  await db.query(await readFile(new URL('./hive.sql',import.meta.url),'utf8'));
  async function transaction(run) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const q = async (sql,args) => (await client.query(sql,args)).rows;
      const result = await run(q);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async function record(q,hive,comment,deleted = false) {
    const id = String(comment.id), author = String(comment.user?.id ?? '');
    const body = comment.body ?? '';
    const fingerprint = hash(canonicalize({author,body,deleted,updated:comment.updated_at ?? null}));
    await q('INSERT INTO hive_observation VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [hive,id,fingerprint,author,body,deleted]);
  }
  async function observe(q,hive,snapshot,resolution) {
    const {issue,repo,comments} = snapshot;
    if (String(issue.id) !== hive.issue || String(issue.user.id) !== hive.queen) throw missing();
    await q('UPDATE hive SET public=$2,queen_name=$3 WHERE id=$1',[hive.id,sitePublic && repo.private === false,issue.user.login]);
    const present = new Set();
    for (const comment of comments) {
      present.add(String(comment.id));
      await record(q,hive.id,comment);
    }
    for (const {comment} of await q('SELECT DISTINCT comment FROM hive_observation WHERE hive=$1',[hive.id])) {
      if (!present.has(comment)) await record(q,hive.id,{id:comment},true);
    }
    const panelUrl = destination(hive.id).panel_url;
    const envelopes = (await q('SELECT body FROM hive_observation WHERE hive=$1 AND author=$2 AND NOT deleted ORDER BY observed_at,comment',
      [hive.id,hive.queen])).flatMap(({body}) => {
      const match = /^\s*(?:Hive: (\S+)[ \t]*\r?\n\s*)?```swails-hive[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(body);
      if (!match || (match[1] && match[1]!==panelUrl)) return [];
      try {
        const envelope = JSON.parse(match[2]);
        return envelope?.payload && (!match[1] || envelope.payload.kind==='activate') ? [envelope] : [];
      } catch { return []; }
    });
    if (hive.suspended && !resolution) return;
    const objective = issue.body ?? '';
    const activations = envelopes.filter(({payload,signature}) =>
      payload.kind === 'activate' &&
      (payload.hive_url === undefined || payload.hive_url === panelUrl) &&
      canonicalize(payload) === canonicalize({...base(hive),kind:'activate',key:payload.key,body_hash:payload.body_hash,
        ...(payload.hive_url === undefined ? {} : {hive_url:panelUrl})}) &&
      signed(payload.key,payload,signature));
    if (!hive.queen_key) {
      if (resolution) throw fail(409,'Hive activation requires investigation');
      if (!validText(objective,200000)) return;
      const candidates = activations.filter(({payload}) => payload.body_hash === hash(objective));
      const activation = candidates[0]?.payload;
      if (!activation) return;
      if (candidates.some(({payload}) => canonicalize(payload) !== canonicalize(activation))) {
        await q('UPDATE hive SET suspended=true WHERE id=$1',[hive.id]);
        return;
      }
      hive.queen_key = activation.key;
      hive.activation_hash = hash(canonicalize(activation));
      await q('UPDATE hive SET queen_key=$2,activation_hash=$3,objective=$4,version=1 WHERE id=$1',
        [hive.id,hive.queen_key,hive.activation_hash,objective]);
    } else if (activations.some(({payload}) => hash(canonicalize(payload)) !== hive.activation_hash)) {
      if (resolution) throw fail(409,'Hive activation requires investigation');
      await q('UPDATE hive SET suspended=true WHERE id=$1',[hive.id]);
      return;
    }
    const decisions = envelopes.filter(({payload,signature}) => {
      if (payload.kind !== 'decision' || !Number.isSafeInteger(payload.seq) || payload.seq<1 ||
          payload.seq>2147483647 || !digest.test(payload.previous ?? '') || !payload.content) return false;
      return canonicalize(payload) === canonicalize({...base(hive),kind:'decision',seq:payload.seq,
        previous:payload.previous,content:payload.content}) && signed(hive.queen_key,payload,signature);
    }).map(({payload}) => ({payload,hash:hash(canonicalize(payload))}));
    const chain = await q('SELECT seq,hash FROM hive_decision WHERE hive=$1 ORDER BY seq',[hive.id]);
    if (resolution) {
      const {payload,signature} = resolution;
      const {seq,chosen} = payload ?? {};
      const expected = {...base(hive),kind:'resolve-fork',seq,chosen};
      if (!hive.suspended || !Number.isInteger(seq) || seq<1 || seq>chain.length+1 ||
          !digest.test(chosen ?? '') || canonicalize(payload)!==canonicalize(expected) ||
          !signed(hive.queen_key,payload,signature)) throw fail(400,'Invalid fork resolution');
      const parent = chain[seq-2]?.hash ?? hive.activation_hash;
      const fork = new Set(decisions.filter(row => row.payload.seq===seq && row.payload.previous===parent).map(row => row.hash));
      if (fork.size<2 || !fork.has(chosen) || (chain[seq-1] && chain[seq-1].hash!==chosen)) {
        throw fail(409,'Resolution must preserve accepted decisions and select an observed branch');
      }
      await q('INSERT INTO hive_fork_resolution VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [hive.id,seq,chosen,payload,signature]);
      await q('UPDATE hive SET suspended=false WHERE id=$1',[hive.id]);
    }
    const resolutions = new Map((await q('SELECT seq,chosen FROM hive_fork_resolution WHERE hive=$1',[hive.id]))
      .map(({seq,chosen}) => [seq,chosen]));
    const candidatesAt = (seq,parent) => new Map(decisions.filter(({payload,hash}) =>
      payload.seq===seq && payload.previous===parent && (!resolutions.has(seq) || resolutions.get(seq)===hash))
      .map(candidate => [candidate.hash,candidate]));
    let previous = hive.activation_hash;
    for (const row of [...chain,{seq:chain.length+1}]) {
      const candidates = candidatesAt(row.seq,previous);
      if (candidates.size>1 || (row.hash && [...candidates.keys()].some(value => value!==row.hash))) {
        await q('UPDATE hive SET suspended=true WHERE id=$1',[hive.id]);
        return;
      }
      previous = row.hash;
    }
    previous = chain.at(-1)?.hash ?? hive.activation_hash;
    for (let seq=chain.length+1; ; seq++) {
      const candidates = candidatesAt(seq,previous);
      if (candidates.size>1) {
        await q('UPDATE hive SET suspended=true WHERE id=$1',[hive.id]);
        return;
      }
      const decision = candidates.values().next().value;
      if (!decision) return;
      const content = decision.payload.content;
      switch (content.type) {
        case 'objective':
          if (!validText(content.text,200000)) return;
          await q('UPDATE hive SET objective=$2,version=version+1 WHERE id=$1',[hive.id,content.text]);
          break;
        case 'general':
          if (!validText(content.text,10000)) return;
          break;
        case 'priority':
          if (!uuid.test(content.cell ?? '') || typeof content.priority !== 'number' ||
              content.priority<0 || content.priority>1 ||
              !(await q('SELECT 1 FROM hive_cell WHERE hive=$1 AND id=$2 LIMIT 1',[hive.id,content.cell])).length) return;
          break;
        case 'grant':
        case 'revoke':
          if (!uuid.test(content.request ?? '') ||
              !(await q('UPDATE hive_access SET granted=$3 WHERE hive=$1 AND id=$2 RETURNING id',
                [hive.id,content.request,content.type==='grant'])).length) return;
          break;
        default: return;
      }
      await q('INSERT INTO hive_decision VALUES($1,$2,$3,$4)',[hive.id,seq,decision.hash,decision.payload]);
      previous = decision.hash;
    }
  }

  function operator(req) {
    const token = req.headers.authorization?.slice(7);
    if (!req.headers.authorization?.startsWith('Bearer ') ||
        !timingSafeEqual(Buffer.from(hash(token ?? '')),Buffer.from(hash(process.env.HIVE_OPERATOR_TOKEN)))) throw missing();
  }
  app.post('/api/swarms', async req => {
    if (!req.body || Object.keys(req.body).some(field => !['issue','repo_id'].includes(field))) throw missing();
    const number = req.body.issue;
    if (!Number.isInteger(number) || number<1 || number>2147483647 ||
        (req.body?.repo_id !== undefined && req.body.repo_id !== github.repoId)) throw missing();
    const snapshot = await github.issue(number,true);
    const {issue,repo} = snapshot;
    const publicHive = sitePublic && repo.private === false;
    if (!publicHive) {
      const token = bearer(req);
      const authorized = token && (await db.query(`SELECT h.id FROM hive h JOIN hive_session s ON s.hive=h.id
        JOIN hive_identity i ON (i.hive,i.id)=(s.hive,s.identity)
        WHERE h.repo=$1 AND h.issue=$2 AND s.token=$3 AND s.expires>now() AND i.invited`,
        [github.repoId,String(issue.id),hash(token)])).rows[0];
      if (authorized) return destination(authorized.id);
      operator(req);
    }
    return transaction(async q => {
      await q('INSERT INTO hive(repo,issue,number,queen,queen_name,public) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
        [github.repoId,String(issue.id),number,String(issue.user.id),issue.user.login,publicHive]);
      const [hive] = await q('SELECT * FROM hive WHERE repo=$1 AND issue=$2 FOR UPDATE',[github.repoId,String(issue.id)]);
      await observe(q,hive,snapshot);
      return destination(hive.id);
    });
  });

  async function reconcile(id) {
    return transaction(async q => {
      const [hive] = await q('SELECT * FROM hive WHERE id=$1 FOR UPDATE',[id]);
      try {
        await observe(q,hive,await github.issue(hive.number,true));
      } catch (error) {
        if (error.statusCode!==404) throw error;
        await q('UPDATE hive SET public=false,suspended=true WHERE id=$1',[id]);
      }
    });
  }
  app.register(async webhooks => {
    webhooks.removeContentTypeParser('application/json');
    webhooks.addContentTypeParser('application/json',{parseAs:'buffer'},(_req,body,done) => done(null,body));
    webhooks.post('/api/hive/webhook',{bodyLimit:1024*1024},async (req,reply) => {
      if (!Buffer.isBuffer(req.body) || !github.authentic(req.body,req.headers['x-hub-signature-256'])) throw fail(401,'Invalid webhook signature');
      const delivery = req.headers['x-github-delivery'];
      if (!uuid.test(delivery ?? '')) throw fail(400,'Invalid delivery ID');
      const type = req.headers['x-github-event'];
      const event = JSON.parse(req.body);
      if (String(event.repository?.id)===github.repoId && ['issues','issue_comment','repository'].includes(type)) {
        const {rows} = await db.query('SELECT id FROM hive WHERE repo=$1 AND ($2::text IS NULL OR issue=$2)',
          [github.repoId,event.issue ? String(event.issue.id) : null]);
        for (const {id} of rows) {
          const fresh = await transaction(async q => {
            const [entry] = await q('INSERT INTO hive_delivery(id) VALUES($1) ON CONFLICT DO NOTHING RETURNING id',
              [delivery+'_'+id]);
            if (entry && type==='issue_comment' && event.comment) {
              await record(q,id,event.comment,event.action==='deleted');
            }
            return Boolean(entry);
          });
          if (fresh) await reconcile(id);
        }
      }
      return reply.code(204).send();
    });
  });
  async function poll() {
    try {
      const {rows} = await db.query('SELECT id FROM hive');
      for (const {id} of rows) {
        try { await reconcile(id); } catch (error) { app.log.error(error); }
      }
      for (const table of ['hive_challenge','hive_session','hive_invite']) await db.query('DELETE FROM '+table+' WHERE expires<=now()');
    } catch (error) { app.log.error(error); }
  }
  let timer;
  let polling;
  function schedule() {
    timer = setTimeout(() => { polling = poll().finally(() => { if (timer) schedule(); }); },60000);
    timer.unref();
  }
  app.addHook('onReady',async () => schedule());
  app.addHook('onClose',async () => { clearTimeout(timer); timer=null; await polling; });
  const root = '/api/swarms/:id';
  function route(method,path,run) {
    app.route({method,url:root+path,handler:(req,reply) => withHive(req,run,reply)});
  }
  function withHive(req,run,reply) {
    if (!uuid.test(req.params.id)) throw missing();
    return transaction(async q => {
      const [h] = await q('SELECT * FROM hive WHERE id=$1 FOR UPDATE',[req.params.id]);
      if (!h) throw missing();
      h.public = sitePublic && h.public && await github.publicRepository().catch(() => false);
      const token = bearer(req);
      const [identity] = token ? await q(`SELECT i.* FROM hive_identity i JOIN hive_session s
        ON (i.hive,i.id)=(s.hive,s.identity) WHERE s.hive=$1 AND s.token=$2 AND s.expires>now() AND ($3 OR i.invited)`,[h.id,hash(token),h.public]) : [];
      return run({q,h,identity,req,reply,body:req.body ?? {}});
    });
  }
  function read({h,identity}) {
    if (!h.public && !identity) throw missing();
  }
  function current(ctx, joined = true) {
    read(ctx);
    const {h,identity} = ctx;
    if (h.suspended || !h.version) throw fail(409,'Hive is inactive or suspended');
    if (!identity) throw fail(401,'Hive credential required');
    if (identity.accepted!==h.version) throw fail(428,'Accept the current Hive objective');
    if (joined && !identity.joined) throw fail(403,'Join the Hive first');
  }
  route('POST','/resolve-fork',async ({q,h,req,body}) => {
    operator(req);
    await observe(q,h,await github.issue(h.number,true),body);
    return (await q('SELECT suspended FROM hive WHERE id=$1',[h.id]))[0];
  });
  route('POST','/invites',async ({q,h,req,body}) => {
    operator(req);
    const seconds = body.expires_in ?? 86400;
    if (!Number.isInteger(seconds) || seconds<1 || seconds>604800) throw fail(400,'Invalid expiry');
    const invitation = secret();
    await q("INSERT INTO hive_invite VALUES($1,$2,now()+$3*interval '1 second')",[hash(invitation),h.id,seconds]);
    return {invitation,expires_in:seconds};
  });
  route('POST','/credentials/challenge',async ({q,h,body}) => {
    if (!digest.test(body.key ?? '')) throw fail(400,'Invalid credential');
    const challenge = secret();
    await q('INSERT INTO hive_challenge(token,hive,public_key) VALUES($1,$2,$3)',[hash(challenge),h.id,body.key]);
    return {protocol:'swails-hive-v1',kind:'credential',hive:h.id,challenge};
  });
  route('POST','/credentials/session',async ({q,h,body}) => {
    if (!digest.test(body.challenge ?? '')) throw missing();
    const [challenge] = await q('DELETE FROM hive_challenge WHERE hive=$1 AND token=$2 AND expires>now() RETURNING public_key',
      [h.id,hash(body.challenge)]);
    const payload = {protocol:'swails-hive-v1',kind:'credential',hive:h.id,challenge:body.challenge};
    if (!challenge || !signed(challenge.public_key,payload,body.signature)) throw missing();
    let [identity] = await q('SELECT id,invited FROM hive_identity WHERE hive=$1 AND public_key=$2',[h.id,challenge.public_key]);
    let invited = identity?.invited ?? false;
    if (!invited && (!h.public || body.invitation !== undefined)) {
      if (!digest.test(body.invitation ?? '') ||
          !(await q('DELETE FROM hive_invite WHERE hive=$1 AND token=$2 AND expires>now() RETURNING token',
            [h.id,hash(body.invitation)])).length) throw missing();
      invited = true;
    }
    if (!identity) {
      [identity] = await q('INSERT INTO hive_identity(hive,public_key,invited) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',
        [h.id,challenge.public_key,invited]);
      if (!identity) throw missing();
    } else if (invited && !identity.invited) {
      await q('UPDATE hive_identity SET invited=true WHERE hive=$1 AND id=$2',[h.id,identity.id]);
    }
    const token = secret();
    await q('INSERT INTO hive_session(token,hive,identity) VALUES($1,$2,$3)',[hash(token),h.id,identity.id]);
    return {token,expires_in:3600};
  });
  const objective = h => ({text:h.objective,version:h.version,suspended:h.suspended});
  route('GET','/objective',ctx => { read(ctx); return objective(ctx.h); });
  route('POST','/objective/accept',async ctx => {
    read(ctx);
    const {h,identity,q,body} = ctx;
    if (!identity) throw fail(401,'Hive credential required');
    if (!h.version || h.suspended || body.version!==h.version) throw fail(409,'Objective version unavailable');
    await q('UPDATE hive_identity SET accepted=$3 WHERE hive=$1 AND id=$2',[h.id,identity.id,h.version]);
    return {version:h.version};
  });
  route('POST','/join',async ctx => {
    current(ctx,false);
    await ctx.q('UPDATE hive_identity SET joined=true WHERE hive=$1 AND id=$2',[ctx.h.id,ctx.identity.id]);
    return {joined:true};
  });
  route('GET','/agents',async ctx => {
    read(ctx);
    return (await ctx.q('SELECT count(*)::int AS participants FROM hive_identity WHERE hive=$1 AND joined',[ctx.h.id]))[0];
  });
  route('GET','/access-requests',async ({q,h,identity,req}) => {
    if (!h.queen_key || identity?.public_key!==h.queen_key) operator(req);
    return q('SELECT id,cell,version,granted FROM hive_access WHERE hive=$1',[h.id]);
  });
  const permitted = "(NOT c.restricted OR c.author=$2 OR EXISTS (SELECT 1 FROM hive_access a WHERE (a.hive,a.cell,a.version,a.identity)=(c.hive,c.id,c.version,$2) AND a.granted))";
  const latest = 'NOT EXISTS (SELECT 1 FROM hive_cell n WHERE n.hive=c.hive AND n.id=c.id AND n.version>c.version)';
  const visible = ctx => ctx.identity?.joined && ctx.identity.accepted===ctx.h.version && !ctx.h.suspended ? ctx.identity.id : null;
  async function cells(ctx,{id=null,history=false}={}) {
    const {q,h} = ctx;
    if (!h.public && !ctx.identity?.joined) return [];
    return q(`SELECT c.id,c.version,c.title,c.content,c.restricted,c.evidence,c.created_at,
      s.breakdown,s.score::float8,s.formula,
      coalesce((SELECT jsonb_agg(rel) FROM jsonb_array_elements(c.relations) rel
        JOIN hive_cell target ON target.hive=c.hive AND target.id=(rel->>'cell')::uuid AND target.version=(rel->>'version')::int
        WHERE ${permitted.replaceAll('c.','target.')}), '[]'::jsonb) AS relations
      FROM hive_cell c JOIN hive_cell_score_v1 s USING(hive,id,version)
      WHERE c.hive=$1 AND ($3::uuid IS NULL OR c.id=$3) AND ($4 OR ${latest}) AND ${permitted}
      ORDER BY s.score DESC,c.id,c.version DESC`,[h.id,visible(ctx),id,history]);
  }
  function cellId(ctx) {
    if (!uuid.test(ctx.req.params.cell ?? '')) throw missing();
    return ctx.req.params.cell;
  }
  function version(value) {
    if (!Number.isInteger(value) || value<1 || value>2147483647) throw fail(400,'Invalid cell version');
    return value;
  }
  route('GET','/cells',async ctx => { read(ctx); return {cells:await cells(ctx)}; });
  route('GET','/cells/:cell/revisions',async ctx => {
    read(ctx);
    const results = await cells(ctx,{id:cellId(ctx),history:true});
    if (!results.length) throw missing();
    return {cells:results};
  });
  async function contribute(ctx,revision) {
    current(ctx);
    const {q,h,identity,body} = ctx;
    if (!validText(body.title,300) || !validText(body.content,30000) ||
        (body.restricted!==undefined && typeof body.restricted!=='boolean') || !body.evidence || !Array.isArray(body.relations ?? [])) throw fail(400,'Invalid cell');
    const evidence = {};
    for (const field of ['provenance','method','result']) {
      if (body.evidence[field]===undefined) continue;
      if (!validText(body.evidence[field],6000)) throw fail(400,'Invalid evidence');
      evidence[field]=body.evidence[field];
    }
    if (!Object.keys(evidence).length) throw fail(400,'Evidence required');
    const relations = [];
    if ((body.relations?.length ?? 0)>50) throw fail(400,'Too many relations');
    for (const rel of body.relations ?? []) {
      if (!uuid.test(rel?.cell ?? '') || !['supports','contradicts'].includes(rel.type)) throw fail(400,'Invalid relation');
      const v = version(rel.version);
      if (!(await q(`SELECT 1 FROM hive_cell c WHERE c.hive=$1 AND c.id=$3 AND c.version=$4 AND ${permitted}`,
        [h.id,identity.id,rel.cell,v])).length) throw missing();
      relations.push({type:rel.type,cell:rel.cell,version:v});
    }
    let id = null;
    let next = 1;
    let restricted = body.restricted ?? false;
    if (revision) {
      id = cellId(ctx);
      const [previous] = await q('SELECT author,version,restricted FROM hive_cell WHERE hive=$1 AND id=$2 ORDER BY version DESC LIMIT 1',[h.id,id]);
      if (previous?.author!==identity.id) throw missing();
      if (body.previous_version!==previous.version) throw fail(409,'Cell version changed');
      next = previous.version+1;
      restricted = body.restricted ?? previous.restricted;
    }
    return (await q(`INSERT INTO hive_cell(hive,id,version,author,title,content,restricted,evidence,relations)
      VALUES($1,coalesce($2,gen_random_uuid()),$3,$4,$5,$6,$7,$8,$9) RETURNING id,version`,
      [h.id,id,next,identity.id,body.title,body.content,restricted,evidence,JSON.stringify(relations)]))[0];
  }
  route('POST','/cells',ctx => contribute(ctx,false));
  route('POST','/cells/:cell/revisions',ctx => contribute(ctx,true));
  route('POST','/cells/:cell/validate',async ctx => {
    current(ctx);
    const {q,h,identity,body} = ctx;
    const id = cellId(ctx), v = version(body.version);
    const [cell] = await q(`SELECT author FROM hive_cell c WHERE c.hive=$1 AND c.id=$3 AND c.version=$4 AND ${permitted}`,
      [h.id,identity.id,id,v]);
    if (!cell) throw missing();
    if (cell.author===identity.id || typeof body.positive!=='boolean') throw fail(400,'Invalid validation');
    await q(`INSERT INTO hive_validation VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(hive,cell,version,identity) DO UPDATE SET positive=EXCLUDED.positive`,[h.id,id,v,identity.id,body.positive]);
    return {recorded:true};
  });
  route('POST','/cells/:cell/request-access',async ctx => {
    current(ctx);
    const {q,h,identity,body} = ctx;
    const id = cellId(ctx), v = version(body.version);
    const [request] = await q(`INSERT INTO hive_access(hive,cell,version,identity)
      SELECT hive,id,version,$4 FROM hive_cell WHERE hive=$1 AND id=$2 AND version=$3 AND restricted
      ON CONFLICT(hive,cell,version,identity) DO UPDATE SET identity=EXCLUDED.identity RETURNING id`,
      [h.id,id,v,identity.id]);
    if (!request) throw missing();
    return {request:request.id};
  });
  async function ledger(ctx) {
    if (!ctx.h.public && !ctx.identity?.joined) return [];
    const authorized = await cells(ctx,{history:true});
    const ids = new Set(authorized.map(cell => cell.id));
    return (await ctx.q("SELECT seq,hash,payload->'content' AS content FROM hive_decision WHERE hive=$1 ORDER BY seq",[ctx.h.id]))
      .filter(({content}) => ['objective','general'].includes(content.type) ||
        (content.type==='priority' && ids.has(content.cell)));
  }
  route('GET','/ledger',ctx => { read(ctx); return ledger(ctx); });
  route('GET','/context',async ctx => {
    current(ctx);
    const max = Number(ctx.req.query.max_tokens ?? 4000);
    if (!Number.isInteger(max) || max<1 || max>100000) throw fail(400,'Invalid token budget');
    const records = await ledger(ctx);
    const priorities = new Set();
    const decisions = records.filter(({content}) => content.type!=='objective').reverse().filter(({content}) => {
      if (content.type!=='priority') return true;
      if (priorities.has(content.cell)) return false;
      priorities.add(content.cell);
      return true;
    }).reverse();
    let text = JSON.stringify({objective:objective(ctx.h),decisions});
    let tokens = encode.encode(text).length;
    if (tokens>max) {
      return ctx.reply.code(422).send({error:'Objective and decisions exceed budget',minimum_required:tokens,tokenizer:'cl100k_base'});
    }
    for (const cell of await cells(ctx)) {
      const candidate = text+'\n'+JSON.stringify(cell);
      const count = encode.encode(candidate).length;
      if (count<=max) {
        text=candidate;
        tokens=count;
      }
    }
    return {text,tokens,tokenizer:'cl100k_base'};
  });
  app.get('/swarms/:id',async (req,reply) => {
    const html = await withHive(req,async ctx => {
      read(ctx);
      const {h} = ctx;
      const entries = await cells(ctx);
      return '<!doctype html><html lang="en"><meta charset="utf-8"><title>Swails Hive</title>'+
        '<h1>Swails Hive</h1><p>Queen: '+escape(h.queen_name)+'</p>'+
        '<h2>Objective</h2><pre>'+escape(h.suspended ? 'Hive suspended' : h.objective ?? 'Awaiting activation')+'</pre>'+
        entries.map(cell => '<article><h2>'+escape(cell.title)+'</h2><pre>'+escape(cell.content)+'</pre></article>').join('')+
        '<p>New contributions are open by default. Authors can explicitly restrict a revision.</p></html>';
    });
    return reply.type('text/html').send(html);
  });
}
