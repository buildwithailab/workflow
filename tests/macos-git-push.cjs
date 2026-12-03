"use strict";
// Real macOS WebView, provider PTYs, OS vault and Git transport. All projects,
// credentials, Git objects and server requests belong to disposable fixtures.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),assert=require("node:assert/strict");
const {Native,until}=require("./macos-chat-permissions.cjs");
assert.equal(process.platform,"darwin");

async function main(){
  const contract=require("./git-push-integration.cjs");
  const h=new Native("saved connection Git push");
  // Security.framework needs the login user's GUI context. Provider profiles
  // remain explicit disposable paths, and Git fixture setup uses a private HOME.
  h.env.HOME=os.homedir();
  h.env.PATH=path.dirname(process.execPath)+path.delimiter+h.env.PATH;
  const project=path.join(h.directory,"project");fs.mkdirSync(project,{mode:0o700});
  const git=process.env.WORKFLOW_MAC_GIT_EXE;
  if(git){
    assert(path.isAbsolute(git)&&fs.statSync(git).isFile(),"test Git executable must be an explicit existing file");
    h.env.PATH=path.dirname(git)+path.delimiter+h.env.PATH;
  }
  // Git fixture setup must not inherit the developer's identity, credential
  // helpers, provider accounts, proxy variables or global Git configuration.
  const environment={...h.env,HOME:h.home,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",
    GIT_AUTHOR_NAME:"Fixture",GIT_COMMITTER_NAME:"Fixture",
    GIT_AUTHOR_EMAIL:"fixture@localhost",GIT_COMMITTER_EMAIL:"fixture@localhost"};
  for(const key of Object.keys(process.env))delete process.env[key];
  Object.assign(process.env,environment);
  let running=false;
  try{
    await contract({
      start:async(options={})=>{Object.assign(h.env,options.env||{});await h.start();running=true;},
      stop:async()=>{await h.stop();running=false;},
      api:(...args)=>h.api(...args),mcp:(...args)=>h.mcp(...args),until,
      temporary:h.directory,project,data:h.data,
      exe:h.env.WORKFLOW_TEST_RPC_EXE,
    });
    console.log("PASS Mac saved-connection routing and authenticated Git contract; controlled providers only");
  }finally{
    if(running){
      for(const kind of ["jira","confluence","bitbucket","sonarqube","fortify"])
        await h.api("atlassian","remove",{kind}).catch(()=>{});
    }
    await h.teardown();
  }
}
main().catch(error=>{
  const location=/tests[\\/]git-push-integration\.cjs:(\d+)/.exec(error.stack||"");
  // Assertion values and server payloads may contain generated credentials.
  // Report only the exception class and contract line, never the raw payload.
  console.error("FAIL Mac saved-connection Git acceptance ("+error.name+")"+(location?" at contract line "+location[1]:""));
  process.exitCode=1;
});
