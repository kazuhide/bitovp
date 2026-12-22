// Read-only auditor for a dedicated, finished evaluation prefix. It must
// never emit object keys, owner IDs, AWS CLI diagnostics or grant contents.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

function s3(operation, params) {
 return JSON.parse(execFileSync("aws",[
 "s3api",operation,"--cli-input-json",JSON.stringify(params),
 "--no-paginate","--no-cli-pager","--output","json",
 ],{encoding:"utf8",stdio:["ignore","pipe","pipe"],maxBuffer:16*1024*1024,timeout:90_000,env:{...process.env,AWS_CLI_AUTO_PROMPT:"off"}}));
}

function inventory(Bucket,Prefix,read){
 const entries=new Map();
 const tokens=new Set();
 let token;
 do {
 const p=read("list-objects-v2",{Bucket,Prefix,...(token&&{ContinuationToken:token})});
 const rows=p.Contents??[];
 if(p.Name!==Bucket||p.Prefix!==Prefix||typeof p.IsTruncated!=="boolean"||!Array.isArray(rows)||p.KeyCount!==rows.length) throw new Error("Incomplete inventory");
 for(const {Key,ETag,LastModified,Size} of rows){
 if(typeof Key!=="string"||!Key.startsWith(Prefix)||entries.has(Key)||typeof ETag!=="string"||!ETag||typeof LastModified!=="string"||!LastModified||!Number.isSafeInteger(Size)||Size<0)throw new Error("Invalid inventory");
 entries.set(Key,JSON.stringify([ETag,Size,LastModified]));
 }
 token=p.NextContinuationToken;
 if(p.IsTruncated ? typeof token!=="string"||!token||tokens.has(token):token!==undefined)throw new Error("Incomplete pagination");
 tokens.add(token);
 } while(token);
 // A prefix containing only folder markers has no inspectable output.
 if(![...entries.keys()].some(k=>!k.endsWith("/")))throw new Error("No objects");
 return entries;
}

export function verifyAcl(Bucket,Prefix,read=s3) {
 if(typeof Bucket!=="string"||!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(Bucket)||
 typeof Prefix!=="string"||!Prefix.endsWith("/")||Prefix.length>1024||
 /[\x00-\x1f\x7f*?\\]/u.test(Prefix)||Prefix.slice(0,-1).split("/").some(segment=>!segment||segment==="."||segment===".."))throw new Error("Invalid target");
 const id=read("get-bucket-acl",{Bucket}).Owner?.ID;
 if(typeof id!=="string"||!/^[a-f0-9]{64}$/i.test(id))throw new Error("Unknown owner");
 const entries=inventory(Bucket,Prefix,read);
 let ownerOnly=0;
 for(const Key of entries.keys()){
 const {Owner,Grants}=read("get-object-acl",{Bucket,Key});
 if(Owner?.ID===id&&Array.isArray(Grants)&&Grants.length===1&&Grants[0]?.Grantee?.Type==="CanonicalUser"&&Grants[0].Grantee.ID===id&&Grants[0].Permission==="FULL_CONTROL")ownerOnly++;
 }
 const after=inventory(Bucket,Prefix,read);
 if(entries.size!==after.size||[...entries].some(([key,value])=>after.get(key)!==value))throw new Error("Objects changed");
 return {ok:ownerOnly===entries.size,total:entries.size,checked:entries.size,ownerOnly};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 if(process.argv.length!==4){
  console.error("Usage: node scripts/verify-eval-output-acl.mjs BUCKET JOB_PREFIX/");
  process.exitCode=2;
 }else try{
  const result=verifyAcl(process.argv[2],process.argv[3]);
  console.log(JSON.stringify(result));
  if(!result.ok)process.exitCode=1;
 }catch{
  console.log(JSON.stringify({ok:false,error:"INCOMPLETE"}));
  console.error("Check AWS CLI v2, read permissions, region and a non-empty, stable job prefix ending in /.");
  process.exitCode=2;
 }
}
