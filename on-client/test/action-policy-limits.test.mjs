import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createActionService} from '../src/actions/service.mjs';
import {readActionStartupConfiguration,ACTION_STARTUP_SCHEMA} from '../src/actions/action-startup-config.mjs';
import {createOnServer} from '../src/server.mjs';

const basePolicy={appId:'aleph-on',audience:'on-client',accessPolicyId:'fixture-policy',allowedActions:['device:revoke'],confirmationTtlMs:60000,timeoutMs:10000};
function fixture(t){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'alekov-policy-limits-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const databasePath=join(root,'fixture.sqlite'),configPath=join(root,'startup.json');
  const db=new DatabaseSync(databasePath);db.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY)');db.close();
  const configure=policy=>{writeFileSync(configPath,JSON.stringify({schema:ACTION_STARTUP_SCHEMA,databasePath,policy})+'\n');return readActionStartupConfiguration(configPath);};
  return {databasePath,configure};
}
test('action timeout overflow and unbounded confirmation windows are rejected before identity, engine, or DB effects',async t=>{
  const {databasePath,configure}=fixture(t),before=readFileSync(databasePath);let identities=0,engineReads=0;
  const engine={get evidenceMode(){engineReads++;throw Error('Invalid policy must be rejected first');}};
  const cases=[['timeoutMs',null],['timeoutMs','10000'],['timeoutMs',false],['timeoutMs',0],['timeoutMs',-1],['timeoutMs',1.5],['timeoutMs',120001],['timeoutMs',2147483648],['timeoutMs',Number.MAX_SAFE_INTEGER],
    ['confirmationTtlMs',null],['confirmationTtlMs',0],['confirmationTtlMs',-1],['confirmationTtlMs',1.5],['confirmationTtlMs',3600001],['confirmationTtlMs',Number.MAX_SAFE_INTEGER]];
  for(const [key,value] of cases){
    const policy={...basePolicy,[key]:value};
    const service=createActionService({engine,resolveContext:()=>{identities++;},databasePath,policy});
    const result=await service.prepare({eventId:'event',actionId:'device:revoke'});
    assert.equal(result.error.code,'ACTION_UNSUPPORTED',`${key}=${value}`);
    assert.throws(()=>configure(policy),{code:'INVALID_ACTION_STARTUP_CONFIGURATION'},`${key}=${value}`);
  }
  for(const value of [undefined,NaN,Infinity,-Infinity]){
    const service=createActionService({engine,resolveContext:()=>{identities++;},databasePath,policy:{...basePolicy,timeoutMs:value}});
    assert.equal((await service.prepare({eventId:'event',actionId:'device:revoke'})).error.code,'ACTION_UNSUPPORTED');
  }
  assert.equal(identities,0);assert.equal(engineReads,0);assert.deepEqual(readFileSync(databasePath),before);
});
test('startup and service accept the same inclusive duration bounds and optional timeout default',async t=>{
  const {databasePath,configure}=fixture(t);
  const engine={evidenceMode:'connected',readEvents:async()=>[],authorizeAction:async()=>null,executeAction:async()=>null,readActionResult:async()=>null};
  for(const policy of [{...basePolicy,timeoutMs:1,confirmationTtlMs:1},{...basePolicy,timeoutMs:120000,confirmationTtlMs:3600000},
    Object.fromEntries(Object.entries(basePolicy).filter(([key])=>key!=='timeoutMs'))]){
    assert.deepEqual(configure(policy).sdpActionStartup.policy,policy);
    const service=createActionService({engine,resolveContext:async()=>null,databasePath,policy});
    const result=await service.prepare({eventId:'event',actionId:'device:revoke'});
    assert.equal(result.mode,'connected','Inclusive duration bounds must configure the service');
    assert.ok(['ACTION_SCOPE_UNVERIFIED','ACTION_TIMEOUT'].includes(result.error.code),'A valid 1 ms budget may expire before identity validation completes');
  }
});

test('public preparation persists only a selected target the confirmation can display',async t=>{
  const {databasePath}=fixture(t);
  const before=readFileSync(databasePath);
  const scope={subjectId:'fixture-subject',projectId:'fixture-project',sessionId:'fixture-session',appId:'aleph-on',audience:'on-client',
    identityVersion:1,accessPolicyId:basePolicy.accessPolicyId,engineGeneration:1,sourcePolicyVersion:'v1'};
  const actionId=basePolicy.allowedActions[0];
  const targets=['subject:'+'a'.repeat(80),'device:'+'b'.repeat(81),'subject:opaque@fixture','device:authorization:fixture'];
  const events=targets.map((id,index)=>({id:'event-'+index,subjectId:scope.subjectId,projectId:scope.projectId,kind:'xdr',
    at:'2026-01-01T00:00:00.000Z',summary:'Synthetic event',evidence:[],rules:[],state:{access:'allowed',session:'active',device:'unknown'},
    supportedActions:[actionId],target:{id,generation:1}}));
  let authorizations=0,dispatches=0;
  const engine={evidenceMode:'connected',projectId:scope.projectId,
    readIdentity:()=>({user:{id:scope.subjectId,label:'Fixture'},device:{id:'fixture-device',label:'Fixture',status:'unknown'},session:{id:scope.sessionId,status:'active'}}),
    readEvents:()=>events,
    authorizeAction:command=>{authorizations++;return {allowed:true,durableOperations:true,context:scope,eventId:command.eventId,actionId,target:command.target,snapshotDigest:command.snapshotDigest};},
    executeAction:()=>{dispatches++;throw Error('Unexpected dispatch');},readActionResult:()=>{throw Error('Unexpected result read');}};
  const actionConfiguration={engine,databasePath,policy:basePolicy,resolveContext:()=>scope};
  const server=createOnServer({engine,actionConfiguration});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(route,body)=>fetch(origin+'/api/actions/'+route,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)});

  for(const event of events.slice(1)){
    const response=await post('prepare',{eventId:event.id,actionId});
    assert.equal(response.status,503);
    const body=await response.json();
    assert.equal(body.error.code,'ACTION_RESULT_UNVERIFIED');
    assert.equal(body.data,undefined);
    assert.ok(!JSON.stringify(body).includes(event.target.id));
  }
  assert.equal(authorizations,0);
  assert.deepEqual(readFileSync(databasePath),before);
  const valid=await post('prepare',{eventId:events[0].id,actionId});
  assert.equal(valid.status,200);
  const prepared=await valid.json();
  assert.equal(prepared.data.status,'prepared');
  assert.deepEqual(prepared.data.target,events[0].target);
  const reader=new DatabaseSync(databasePath,{readOnly:true});
  try{assert.equal(reader.prepare('SELECT COUNT(*) AS total FROM alekov_action_intents').get().total,1);}
  finally{reader.close();}

  // A trusted caller may already have a wider ID on file. The public result
  // can still return its scoped receipt without including that target.
  const internal=await createActionService(actionConfiguration).prepare({eventId:events[2].id,actionId});
  assert.equal(internal.ok,true);
  const previous=await post('result',{requestId:internal.data.requestId});
  assert.equal(previous.status,200);
  const receipt=await previous.json();
  assert.equal(receipt.data.receiptId,internal.data.receiptId);
  assert.equal(receipt.data.status,'prepared');
  assert.equal(receipt.data.target,undefined);
  assert.equal(dispatches,0);
});
