import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount, turn, drain, textOf } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const m=mount({providers:{grok:false,codex:false,opencode:{bin:'missing-test-cli'}}})
const cli=join(m.root,'installed.mjs'),installer=join(m.root,'installer.mjs'),count=join(m.root,'installs')
writeFileSync(installer,`import{writeFileSync,appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(count)},'1');writeFileSync(${JSON.stringify(cli)},${JSON.stringify("if(process.argv.includes('--version'))console.log('fixture 1.0');else if(process.argv.includes('status'))console.log('logged in');else console.log(JSON.stringify({type:'text',part:{text:'INSTALLED_OK'}}))")})`)
m.adapter.config.providers.opencode.installCommand={bin:process.execPath,args:[installer],binPath:process.execPath,binArgs:[cli]}
m.adapter.config.providers.opencode.buildArgs=()=>[]
m.adapter.config.providers.opencode.statusArgs=['status']
m.adapter.config.providers.opencode.signedIn=t=>t.includes('logged in')
assertEqual(m.adapter.setup.status('opencode').installed,false,'a missing CLI is reported accurately')
await Promise.all([m.adapter.setup.ensure('opencode'),m.adapter.setup.ensure('opencode')])
assert(existsSync(cli),'installation really creates the executable entrypoint')
assertEqual(m.adapter.setup.status('opencode').installed,true,'the installed launch target is adopted')
assertEqual((await m.adapter.signIn.status('opencode')).signedIn,true,'authentication uses the installed launch target')
assertEqual(textOf(await drain(m.adapter,turn('opencode','m'))),'INSTALLED_OK','the route works immediately without restarting')
const {readFileSync}=await import('node:fs')
assertEqual(readFileSync(count,'utf8'),'1','concurrent requests share one install')

const refused=mount({autoInstall:false,providers:{grok:false,codex:false,opencode:{bin:'missing-test-cli'}}})
assertMatch((await drain(refused.adapter,turn('opencode','m'))).error,/not installed|autoInstall/,'disabled automatic installation fails explicitly')
assertEqual(existsSync(join(refused.root,'ledger.json')),true,'a refused turn records failure in the isolated ledger')

const setup=m.webRoutes.find(r=>r.path==='/llm-cli/setup.json'),action=m.webRoutes.find(r=>r.path==='/llm-cli/setup')
assert(setup&&action,'setup status and actions are registered')
async function call(route,{address='127.0.0.1',method='GET',body='',token,dashboard,owner}={}){
 const response={status:0,body:'',writeHead(code){this.status=code},end(value){this.body=String(value)}}
 await route.handler({url:route.path,method,body,headers:{'x-llm-cli-setup':token,'x-llm-cli-token':dashboard},socket:{remoteAddress:address}},response,owner?{principal:{kind:'owner'},signal:{aborted:false}}:undefined)
 return response
}
const local=await call(setup),view=JSON.parse(local.body)
assertEqual(local.status,200,'local setup status is available')
assert(view.actionToken,'setup actions have a token')
assertEqual((await call(setup,{address:'192.0.2.2'})).status,403,'remote readers cannot obtain the action token')
assertEqual((await call(action,{method:'POST',body:JSON.stringify({provider:'opencode',action:'signin'})})).status,403,'actions without a token are refused')
assertEqual((await call(action,{method:'POST',token:view.actionToken,body:JSON.stringify({provider:'opencode',action:'signin'})})).status,200,'an authenticated account is reused')
const opencodeSetup=view.providers.find(row=>row.id==='opencode')
assertEqual(opencodeSetup?.links?.[0]?.id,'opencode-console','setup advertises the provider links')
const linked=await call(action,{method:'POST',token:view.actionToken,body:JSON.stringify({provider:'opencode',action:'link',link:'opencode-console'})})
assertEqual(linked.status,200,'the link action is accepted')
assertEqual(JSON.parse(linked.body).link,'opencode-console','the link action echoes the link id')
assertEqual((await call(action,{method:'POST',token:view.actionToken,body:JSON.stringify({provider:'unknown',action:'install'})})).status,400,'unknown providers fail without installing anything')
assertEqual((await call(action,{method:'POST',address:'192.0.2.2',token:view.actionToken,body:JSON.stringify({provider:'opencode',action:'install'})})).status,403,'a remote action is refused even with a token')
assertEqual((await call(action,{token:view.actionToken})).status,405,'setup changes require POST')
assertEqual((await call(action,{method:'POST',token:view.actionToken,body:JSON.stringify({provider:'__proto__',action:'install'})})).status,400,'prototype keys cannot select installer routes')

// A remote owner holding the dashboard token may manage credentials, but
// installing a binary still requires the host.
const remoteMount=mount({dashboardToken:'r'.repeat(32),autoInstall:false,providers:{grok:false,codex:false,opencode:{bin:process.execPath,statusArgs:['-e','process.exit(1)']}}})
const remoteSetup=remoteMount.webRoutes.find(r=>r.path==='/llm-cli/setup.json'),remoteAction=remoteMount.webRoutes.find(r=>r.path==='/llm-cli/setup')
assertEqual((await call(remoteSetup,{address:'192.0.2.2'})).status,403,'a remote reader without the dashboard token cannot obtain the setup token')
const remoteView=await call(remoteSetup,{address:'192.0.2.2',dashboard:'r'.repeat(32)})
assertEqual(remoteView.status,200,'a remote owner with the dashboard token can read setup')
const remoteBody=JSON.parse(remoteView.body)
assertEqual(remoteBody.remote,true,'remote setup is labelled as remote')
assertEqual((await call(remoteAction,{address:'192.0.2.2',method:'POST',token:remoteBody.actionToken,body:JSON.stringify({provider:'opencode',action:'status'})})).status,403,'the setup token alone is not enough remotely')
assertEqual((await call(remoteAction,{address:'192.0.2.2',method:'POST',token:remoteBody.actionToken,dashboard:'r'.repeat(32),body:JSON.stringify({provider:'opencode',action:'status'})})).status,200,'a remote owner can check sign-in status')
assertEqual((await call(remoteAction,{address:'192.0.2.2',method:'POST',token:remoteBody.actionToken,dashboard:'r'.repeat(32),body:JSON.stringify({provider:'opencode',action:'install'})})).status,403,'installation stays on the host')

// A signed-in Harness owner is already authenticated; the separate dashboard
// token is not needed to see or use the credential controls.
const ownerView=await call(remoteSetup,{address:'192.0.2.2',owner:true})
assertEqual(ownerView.status,200,'a signed-in Harness owner can read setup remotely')
const ownerBody=JSON.parse(ownerView.body)
assertEqual(ownerBody.remote,true,'owner setup is labelled as remote')
assertEqual((await call(remoteAction,{address:'192.0.2.2',method:'POST',token:ownerBody.actionToken,owner:true,body:JSON.stringify({provider:'opencode',action:'status'})})).status,200,'a signed-in Harness owner can check sign-in status remotely')
assertEqual((await call(remoteAction,{address:'192.0.2.2',method:'POST',token:ownerBody.actionToken,owner:true,body:JSON.stringify({provider:'opencode',action:'install'})})).status,403,'owner installation still stays on the host')

// A remote link/sign-in for a missing CLI must fail before ensure() can install
// it, even when autoInstall is on. Local install behavior is unchanged.
const remoteInstallMarker=join(m.root,'remote-install-marker')
const remoteInstaller=join(m.root,'remote-installer.mjs')
writeFileSync(remoteInstaller,`import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(remoteInstallMarker)},'1')`)
const installMount=mount({dashboardToken:'r'.repeat(32),providers:{grok:false,codex:false,opencode:{bin:'missing-test-cli',installCommand:{bin:process.execPath,args:[remoteInstaller],binPath:process.execPath}}}})
const installSetup=installMount.webRoutes.find(r=>r.path==='/llm-cli/setup.json'),installAction=installMount.webRoutes.find(r=>r.path==='/llm-cli/setup')
const installView=await call(installSetup,{address:'192.0.2.2',dashboard:'r'.repeat(32)})
assertEqual(installView.status,200,'a remote owner can read setup before a remote link')
const installBody=JSON.parse(installView.body)
for(const action of ['link','signin']){
  const refused=await call(installAction,{address:'192.0.2.2',method:'POST',token:installBody.actionToken,dashboard:'r'.repeat(32),body:JSON.stringify({provider:'opencode',action,link:'opencode-console'})})
  assertEqual(refused.status,409,`a remote ${action} cannot install a missing CLI`)
  assertMatch(JSON.parse(refused.body).error??'',/install.*host|host.*install/i,`the remote ${action} error tells the owner to install on the host`)
}
assertEqual(existsSync(remoteInstallMarker),false,'a remote link/sign-in never runs the installer')

const broken=mount({providers:{grok:false,codex:false,opencode:{bin:'missing-test-cli',installCommand:{bin:process.execPath,args:['-e','process.exit(9)'],binPath:process.execPath}}}})
let error
try{await broken.adapter.setup.ensure('opencode')}catch(e){error=e.message}
assertMatch(error,/installation failed.*9/,'installation refusal is reported accurately')
assertEqual(broken.adapter.setup.status('opencode').installed,false,'a failed installer does not mark the CLI installed')
assertEqual(broken.adapter.setup.pending.size,0,'a failed install releases its in-flight slot')

const invalidVersion=join(m.root,'invalid-version.mjs')
writeFileSync(invalidVersion,'process.exit(2)')
const invalid=mount({providers:{grok:false,codex:false,opencode:{bin:'missing-test-cli',installCommand:{bin:process.execPath,args:['-e','process.exit(0)'],binPath:process.execPath,binArgs:[invalidVersion]}}}})
try{await invalid.adapter.setup.ensure('opencode')}catch(e){error=e.message}
assertMatch(error,/version check/,'a failed post-install version check is surfaced')
assertEqual(invalid.adapter.setup.status('opencode').installed,false,'an unusable new binary is rolled back')
console.log('ok  setup.test')
