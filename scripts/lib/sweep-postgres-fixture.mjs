import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import postgres from 'postgres';
import yaml from 'js-yaml';
import { createClient } from '@supabase/supabase-js';
import { listenOnPort, releaseTcpPorts, reserveTcpPorts } from './free-tcp-port.mjs';
import { startChildOnPorts, stopChild } from './start-on-port.mjs';

export const root = path.resolve(new URL('../..', import.meta.url).pathname);
const host = process.env.ROO_TEST_HOST || '127.0.0.1';
const migrationDir = path.join(root, 'supabase/migrations');
const postgresAction = '.github/actions/postgres/action.yml';
const pinnedPostgrest = yaml.load(fs.readFileSync(path.join(root, postgresAction), 'utf8')).runs.steps.find((step) => step.env?.POSTGREST_VERSION).env.POSTGREST_VERSION;
const jwtSecret = 'local-persistence-proof-secret-never-production';

const readMigration = (name) => fs.readFileSync(path.join(migrationDir, name), 'utf8');
export const functionDefinition = (name, qualifiedName) => {
  const source = readMigration(name);
  const escaped = qualifiedName.replaceAll('.', '\\.');
  const expression = new RegExp(`create(?: or replace)? function ${escaped}\\([\\s\\S]*?\\n\\$[a-z0-9_]*\\$;`, 'i');
  const match = source.match(expression);
  assert.ok(match, `Actual definition missing: ${name}:${qualifiedName}`);
  return match[0];
};

export const createSweepPostgresFixture = async ({ excludedMigrations = [], beforeMigrations, pgBin: requestedPgBin, postgrestBin: requestedPostgrestBin, libraryPath, ports = {} } = {}) => {
  assert.equal(process.env.ROO_TEST_POSTGRES_HOST || host, host);
  const pgBin = requestedPgBin || process.env.PG_BIN || '/tmp/roo-request-pg17/runtime/usr/lib/postgresql/17/bin';
  const postgrestBin = requestedPostgrestBin || process.env.POSTGREST_BIN || '/tmp/roo-request-postgrest/postgrest';
  const env = {...process.env, LC_ALL: 'C', LD_LIBRARY_PATH: libraryPath || process.env.LD_LIBRARY_PATH || '/tmp/roo-request-pg17/runtime/usr/lib/x86_64-linux-gnu'};
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'roo-persistence-sweep-'));
  const dataDir = path.join(scratch, 'data');
  let pgPort, restPort, postgresProcess;
  const explicitPorts = [ports.postgres, ports.rest ?? ports.postgrest, ports.proxy].filter(Boolean);
  await reserveTcpPorts(host, explicitPorts);
  const run = (binary, args) => {
    const result = spawnSync(binary, args, {env, encoding:'utf8',timeout:60000,maxBuffer:16*1024*1024});
    if (result.status !== 0) throw new Error(`${path.basename(binary)} failed: ${result.stderr || result.stdout}`);
    return result.stdout.trim();
  };
  let postgresVersion, postgrestVersion;
  const manifest = [];
  const requestLog = [];
  let runningRequests = 0;
  let paused = false;
  const requestDrainers = new Set();
  const drain = () => runningRequests ? new Promise(resolve => requestDrainers.add(resolve)) : Promise.resolve();
  let sql;
  let proxy;
  let restProcess;
  let requestHook = null;
  let authHandler = null;
  let providerHandler = null;
  const stop = async () => {
    await releaseTcpPorts(host, explicitPorts);
    if (proxy) {proxy.closeAllConnections();await new Promise((resolve)=>proxy.close(resolve));proxy=null;}
    if (restProcess) await stopChild(restProcess);
    if (sql) await sql.end({timeout:5});
    if (postgresProcess) await stopChild(postgresProcess);
  };
  try {
    postgresVersion = run(path.join(pgBin,'postgres'),['--version']);
    assert.match(postgresVersion,/PostgreSQL\) 17\./);
    postgrestVersion = run(postgrestBin,['--version']);
    assert.equal(postgrestVersion, `PostgREST ${pinnedPostgrest}`, `${postgrestBin} is not the PostgREST pinned in ${postgresAction}`);
    run(path.join(pgBin,'initdb'),['-D',dataDir,'--auth=trust','--no-locale','--encoding=UTF8']);
    fs.appendFileSync(path.join(dataDir,'pg_hba.conf'),'\nhost all all samehost trust\n');
    const postgresLog = path.join(scratch, 'postgres.log');
    const postmasterReady = ([port]) => {
      const lines = fs.existsSync(path.join(dataDir, 'postmaster.pid')) ? fs.readFileSync(path.join(dataDir, 'postmaster.pid'), 'utf8').split('\n') : [];
      return Number(lines[3]) === port && lines[7]?.trim() === 'ready';
    };
    ({ ports: [pgPort], child: postgresProcess } = await startChildOnPorts({
      host,
      requested: [ports.postgres ?? 0],
      output: () => fs.readFileSync(postgresLog, 'utf8'),
      isReady: postmasterReady,
      spawnChild: ([port], launch) => {
        const log = fs.openSync(postgresLog, 'w');
        postgresProcess = launch.spawn(path.join(pgBin, 'postgres'), ['-D', dataDir, '-p', String(port), '-h', host, '-k', scratch], { env, stdio: ['ignore', log, log] });
        fs.closeSync(log);
        return postgresProcess;
      },
    }));
    sql=postgres({host,port:pgPort,database:'postgres',max:8,prepare:false,onnotice(notice){fs.appendFileSync(path.join(scratch,'schema-notices.log'),`${notice.message}\n`);}});
    let migrationConnection;
    const apply = async (name, text = readMigration(name), selection = 'complete migration') => {
      try {await (migrationConnection || sql).unsafe(text);} catch (error) {throw new Error(`Schema closure ${name} (${selection}): ${error.message}`,{cause:error});}
      const output=path.join(scratch,`applied-${manifest.length}.sql`);
      fs.writeFileSync(output,text);
      manifest.push({file:`supabase/migrations/${name}`,selection,sha256:crypto.createHash('sha256').update(text).digest('hex'),appliedSql:output});
    };
    const selectedBootstrap = fs.readFileSync(path.join(root, 'scripts/fixtures/sanity-sql/platform-bootstrap.sql'), 'utf8');
    const bootstrapSql = beforeMigrations ? selectedBootstrap.replace(/^create table storage\.(buckets|objects).*;$/gm, '') : selectedBootstrap;
    await sql.unsafe(bootstrapSql.replace("select nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'", "select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid"));
    if (beforeMigrations) await beforeMigrations({sql,scratch,host,pgPort,postgresPid:postgresProcess.pid,jwtSecret,databaseUrl:`postgres://${os.userInfo().username}@${host}:${pgPort}/postgres`});
    migrationConnection = await sql.reserve();
    try {
      const names = fs.readdirSync(migrationDir).filter(name => name.endsWith('.sql')).sort();
      assert.ok(excludedMigrations.every(name => names.includes(name)), 'Excluded migration must exist');
      for (const name of names.filter(name => !excludedMigrations.includes(name))) await apply(name);
    } finally { migrationConnection.release(); migrationConnection = null; }
    await sql.unsafe("update migration.commerce_control set primary_backend='supabase',generation=0,starts_paused=false");
    const upstreamFetch=globalThis.fetch;
    const restLogPath = path.join(scratch, 'postgrest.log');
    ({ ports: [restPort], child: restProcess } = await startChildOnPorts({
      host,
      requested: [ports.rest ?? ports.postgrest ?? 0],
      output: () => fs.readFileSync(restLogPath, 'utf8'),
      isReady: async ([port]) => {
        try {
          return (await upstreamFetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(300) })).status < 500;
        } catch {
          return false;
        }
      },
      spawnChild: ([port], launch) => {
        const log = fs.openSync(restLogPath, 'w');
        const child = launch.spawn(postgrestBin, [], { env: { ...env, PGRST_DB_URI: `postgres://${os.userInfo().username}@${host}:${pgPort}/postgres`, PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon', PGRST_JWT_SECRET: jwtSecret, PGRST_SERVER_HOST: host, PGRST_SERVER_PORT: String(port) }, stdio: ['ignore', log, log] });
        fs.closeSync(log);
        return child;
      },
    }));
    proxy=http.createServer(async(req,res)=>{
      runningRequests += 1;
      try {
        const parts=[];for await(const chunk of req)parts.push(chunk);
        const body=Buffer.concat(parts);
        const parsed=body.length?(String(req.headers['content-type']||'').includes('application/json')?JSON.parse(body):body.toString()):null;
        const request={method:req.method,path:req.url,body:parsed};
        requestLog.push({method:req.method,path:req.url,rpc:req.url.startsWith('/rest/v1/rpc/')?req.url.slice(13):null});
        if(req.url.startsWith('/provider/')) {
          assert.ok(providerHandler,'Provider HTTP response fixture must be explicitly supplied');
          const result=await providerHandler({...request,path:req.url.slice(9)});
          res.writeHead(result.status||200,{'content-type':'application/json'});res.end(JSON.stringify(result.body));return;
        }
        if(req.url.startsWith('/auth/v1/')) {
          assert.ok(authHandler,'Auth response fixture must be explicitly supplied');
          const result=await authHandler(request);
          res.writeHead(result.status||200,{'content-type':'application/json'});res.end(JSON.stringify(result.body));return;
        }
        assert.ok(req.url.startsWith('/rest/v1/'),'transparent proxy only supports REST/Auth paths');
        if(requestHook)await requestHook('before',request);
        if (paused) { res.writeHead(503); res.end(); return; }
        const headers={...req.headers};delete headers.host;delete headers.connection;delete headers['content-length'];
        const response=await upstreamFetch(`http://${host}:${restPort}${req.url.slice(8)}`,{method:req.method,headers,body:['GET','HEAD'].includes(req.method)?undefined:body,signal:AbortSignal.timeout(30000)});
        const responseBody=await response.text();
        if(requestHook)await requestHook('after',{...request,status:response.status,response:responseBody?JSON.parse(responseBody):null});
        res.writeHead(response.status,{'content-type':response.headers.get('content-type')||'application/json'});res.end(responseBody);
      }catch(error){if(!res.destroyed){res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({code:'FIXTURE_PROXY_ERROR',message:error.message}));}}
      finally { runningRequests -= 1; if (!runningRequests) { for (const resolve of requestDrainers) resolve(); requestDrainers.clear(); } }
    });
    await listenOnPort(proxy, host, ports.proxy ?? 0);
    const origin=`http://${host}:${proxy.address().port}`;
    const header=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url');
    const payload=Buffer.from(JSON.stringify({role:'service_role',iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600})).toString('base64url');
    const token=`${header}.${payload}.${crypto.createHmac('sha256',jwtSecret).update(`${header}.${payload}`).digest('base64url')}`;
    const client=createClient(origin,token,{auth:{autoRefreshToken:false,persistSession:false,detectSessionInUrl:false}});
    return {sql,client,origin,token,scratch,manifest,requestLog,pgBin,host,postgresVersion,postgrestVersion,postgrestUrl:`http://${host}:${restPort}`,pgPort,restPort,postgresPid:postgresProcess.pid,postgrestPid:restProcess.pid,stop,drain,apply,pause(){paused=true;},resume(){paused=false;},setRequestHook(fn){requestHook=fn;},setAuthHandler(fn){authHandler=fn;},setProviderHandler(fn){providerHandler=fn;}};
  } catch(error) {await stop();throw Object.assign(error,{scratch,manifest});}
};
