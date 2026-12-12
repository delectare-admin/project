'use strict';
// Independent codebase: does not replace anti-spam or notification functions.
const {initializeApp}=require('firebase-admin/app');
const {getStorage}=require('firebase-admin/storage');
const {onObjectFinalized}=require('firebase-functions/v2/storage');
const {onSchedule}=require('firebase-functions/v2/scheduler');
const logger=require('firebase-functions/logger');
const {spawn}=require('node:child_process');
const {createWriteStream,accessSync,chmodSync,constants:fsConstants,copyFileSync,existsSync,mkdirSync,renameSync,statSync,unlinkSync}=require('node:fs');
const {createServer}=require('node:http');
const {pipeline}=require('node:stream/promises');
// Local media input / accurate failure reporting v2
const {mkdtemp,rm,readFile,open,stat}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const path=require('node:path');
const {createHash,randomInt,randomUUID}=require('node:crypto');
initializeApp();
const BUCKET='testo-movie-site.firebasestorage.app';
const REGION='us-east1';
const options={region:REGION,memory:'2GiB',cpu:1,timeoutSeconds:540,
  minInstances:0,maxInstances:1,concurrency:1};
const validateOptions={...options,memory:'4GiB',cpu:2,maxInstances:2};
const FASTSTART_MAX_BYTES=256*1024*1024;
const FASTSTART_BUDGET_MS=240000;
const VALIDATION_LEASE_MS=10*60*1000;
const SHORT_ID_ALPHABET='23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz';
const SHORT_ID_LENGTH=11;
const SHORT_ID_RE=/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz]{11,12}$/;
function isValidShortId(value) {
  return typeof value==='string'&&SHORT_ID_RE.test(value);
}
function generateShortId(length=SHORT_ID_LENGTH) {
  let out='';
  for (let i=0; i<length; i++) out+=SHORT_ID_ALPHABET[randomInt(0,SHORT_ID_ALPHABET.length)];
  return out;
}
async function claimVideoLink(database,{preferredShortId='',fullPath,visibility,uploaderUid}) {
  const record={fullPath,visibility,uploaderUid:uploaderUid||'',updatedAt:Date.now()};
  const tryIds=isValidShortId(preferredShortId)?[preferredShortId]:[];
  for (let attempt=0; attempt<8; attempt++) {
    const candidate=tryIds[attempt]||generateShortId();
    const ref=database.doc('videoLinks/'+candidate);
    const outcome=await database.runTransaction(async tx=>{
      const snap=await tx.get(ref);
      if (!snap.exists) {
        tx.create(ref,{shortId:candidate,...record});
        return 'created';
      }
      if (snap.data()?.fullPath===fullPath) {
        tx.set(ref,{shortId:candidate,...record});
        return 'reused';
      }
      return 'collision';
    });
    if (outcome!=='collision') return {shortId:candidate,created:outcome==='created'};
  }
  throw new Error('short-id-allocation-failed');
}
function checkPathExists(filePath) {
  if (!filePath||typeof filePath!=='string') return false;
  try { return existsSync(filePath); } catch { return false; }
}
function loadStaticBinaryPath(moduleName,prop='') {
  try {
    const loaded=require(moduleName);
    const value=prop?loaded?.[prop]:loaded;
    return typeof value==='string'&&value.trim()?value.trim():'';
  } catch {
    return '';
  }
}
function ensureExecutableBinary(candidate,toolName) {
  if (!candidate||typeof candidate!=='string') return '';
  let info;
  try { info=statSync(candidate); } catch { return ''; }
  if (!info.isFile()) return '';
  if (process.platform==='win32') return candidate;
  try {
    accessSync(candidate,fsConstants.X_OK);
    return candidate;
  } catch {}
  try {
    chmodSync(candidate,0o755);
    accessSync(candidate,fsConstants.X_OK);
    return candidate;
  } catch {}
  let temp='';
  try {
    const binDir=path.join(tmpdir(),'submovie-media-bin');
    mkdirSync(binDir,{recursive:true});
    const target=path.join(binDir,toolName);
    try {
      if (statSync(target).isFile()) {
        accessSync(target,fsConstants.X_OK);
        return target;
      }
    } catch {}
    temp=path.join(binDir,`${toolName}.${process.pid}.${randomUUID()}`);
    copyFileSync(candidate,temp);
    chmodSync(temp,0o755);
    renameSync(temp,target);
    temp='';
    accessSync(target,fsConstants.X_OK);
    return target;
  } catch {
    if (temp) { try { unlinkSync(temp); } catch {} }
    return '';
  }
}
function resolveMediaBinary(toolName,staticModule,staticProp='') {
  const exeName=process.platform==='win32'?toolName+'.exe':toolName;
  const staticPath=loadStaticBinaryPath(staticModule,staticProp);
  const candidates=[
    path.join(__dirname,'.media-bin',exeName),
    ...(exeName!==toolName?[path.join(__dirname,'.media-bin',toolName)]:[]),
    staticPath
  ].filter(Boolean);
  for (const candidate of candidates) {
    const usable=ensureExecutableBinary(candidate,toolName);
    if (usable) return usable;
  }
  logger.warn('media-tool-missing',{tool:toolName,platform:process.platform,arch:process.arch,candidates});
  return staticPath||path.join(__dirname,'.media-bin',exeName);
}
const ffmpeg=resolveMediaBinary('ffmpeg','ffmpeg-static');
const ffprobe=resolveMediaBinary('ffprobe','ffprobe-static','path');
const {getFirestore,FieldValue}=require('firebase-admin/firestore');
const {MAX_VIDEO_BYTES,POLICY_VERSION,validateProbe,invalid:invalidUpload}=require('./upload-policy.cjs');
const {cleanDetails,validateThumbnail}=require('./video-metadata.cjs');
function runMediaTool(binary,args,timeoutMs=150000) {
 return new Promise((resolve,reject)=>{
  const child=spawn(binary,args,{stdio:['ignore','pipe','pipe'],shell:false});
  let stdout='',stderr='',timedOut=false,overflow=false,settled=false;
  const started=Date.now();
  const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},timeoutMs);
  function fail(message,code='',signal=''){
   if(settled)return;settled=true;clearTimeout(timer);
   const error=new Error(message);
   error.ffmpegCode=code;error.ffmpegSignal=signal||'';
   error.command=String(binary||'');
   error.commandExists=checkPathExists(binary);
   error.elapsedMs=Date.now()-started;
   error.detail=stderr.replace(/https?:\/\/[^\s]+/g,'<media>').slice(-2000);
   reject(error);
  }
  child.stdout.on('data',data=>{
   stdout+=data.toString();
   if(stdout.length>1024*1024&&!overflow){overflow=true;child.kill('SIGKILL');}
  });
  child.stderr.on('data',data=>{stderr=(stderr+data.toString()).slice(-24000);});
  child.once('error',err=>fail('media-tool-start-failed',err?.code||'',''));
  child.once('close',(code,signal)=>{
   if(settled)return;
   if(timedOut)return fail('media-tool-timeout',code??'',signal||'');
   if(overflow)return fail('media-tool-output-too-large',code??'',signal||'');
   if(signal)return fail('media-tool-crashed',code??'',signal);
   if(code!==0)return fail('media-decode-failed',code??'','');
   settled=true;clearTimeout(timer);resolve({stdout,stderr,elapsedMs:Date.now()-started});
  });
 });
}
function extractHttpStatus(error) {
 const candidates=[error?.code,error?.status,error?.statusCode,error?.response?.status];
 for(const c of candidates){
  const n=Number(c);
  if(Number.isInteger(n)&&n>=100&&n<=599)return n;
 }
 return null;
}
function classifyInspectionFailure(error,stage,attempt,upstreamError=null) {
 const httpStatus=extractHttpStatus(error)??extractHttpStatus(upstreamError);
 const rawCode=error?.code??error?.ffmpegCode??upstreamError?.code??error?.name??'';
 const code=String(rawCode).replace(/[^A-Za-z0-9_.:-]/g,'').slice(0,64);
 const signal=String(error?.ffmpegSignal||'').replace(/[^A-Za-z0-9_-]/g,'').slice(0,32);
 let reason='internal-error';
 if(error?.invalidUpload)reason=error.reasonCode||'invalid-upload';
 else if(error?.name==='TimeoutError'||code==='ABORT_ERR')reason=stage==='download'?'download-timeout':'operation-timeout';
 else if(['media-decode-failed','media-tool-timeout','media-tool-crashed','media-tool-start-failed','media-tool-output-too-large','publication-conflict','video-size-invalid'].includes(error?.message))reason=error.message;
 else if(httpStatus)reason='upstream-http-'+httpStatus;
 else if(code)reason='error-'+code.toLowerCase();
 const publicFailure={stage:String(stage||'unknown').slice(0,32),reason:reason.slice(0,64),code,httpStatus,signal,attempt:Number(attempt)||0,at:Date.now()};
 const serverDetails={...publicFailure,message:String(error?.message||'').slice(0,500),elapsedMs:Number.isFinite(error?.elapsedMs)?error.elapsedMs:null,detail:String(error?.detail||'').slice(0,2000)};
 if(error?.command)serverDetails.command=String(error.command).slice(0,500);
 if(typeof error?.commandExists==='boolean')serverDetails.commandExists=error.commandExists;
 if(upstreamError){
  serverDetails.upstreamCode=String(upstreamError.code||upstreamError.name||'').slice(0,64);
  serverDetails.upstreamMessage=String(upstreamError.message||'').slice(0,300);
 }
 return {publicFailure,serverDetails};
}

function jobKey(name,generation) {
  return createHash('sha256').update(BUCKET+'\n'+name+'\n'+generation).digest('hex');
}
function frameTime(duration,random=Math.random) {
  if (!Number.isFinite(duration)||duration<=0) throw new Error('duration-unavailable');
  return Math.max(0,Math.min(duration-.001,duration*(.1+random()*.8)));
}
function parseDuration(text) {
  const match=text.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  if (!match) throw new Error('duration-unavailable');
  return Number(match[1])*3600+Number(match[2])*60+Number(match[3]);
}
function runFFmpeg(args,allowProbeExit=false) {
  return new Promise((resolve,reject) => {
    const child=spawn(ffmpeg,args,{stdio:['ignore','ignore','pipe'],shell:false});
    let stderr='',timedOut=false,settled=false;
    const started=Date.now();
    const timer=setTimeout(() => { timedOut=true; child.kill('SIGKILL'); },150000);
    const fail=(message,code,signal) => {
      if (settled) return; settled=true; clearTimeout(timer);
      const error=new Error(message);
      error.ffmpegCode=code; error.ffmpegSignal=signal || '';
      error.command=String(ffmpeg || '');
      error.commandExists=checkPathExists(ffmpeg);
      error.elapsedMs=Date.now()-started;
      error.detail=stderr.replace(/https?:\/\/[^\s]+/g,'<media>').slice(-2000);
      reject(error);
    };
    child.stderr.on('data',data => { stderr=(stderr+data.toString()).slice(-24000); });
    child.once('error',error => fail('ffmpeg-start-failed',error.code || '',null));
    child.once('close',(code,signal) => {
      if (settled) return;
      if (timedOut) return fail('ffmpeg-timeout',code,signal);
      if (signal) return fail('ffmpeg-crashed-'+signal,code,signal);
      if (code!==0 && !(allowProbeExit && code===1)) return fail('video-decode-failed',code,null);
      settled=true; clearTimeout(timer); resolve(stderr);
    });
  });
}
function thumbnailErrorDetails(error) {
  return {reason:error.message || 'unknown',code:error.code || '',stage:error.thumbnailStage || '',
    ffmpegCode:error.ffmpegCode ?? '',signal:error.ffmpegSignal || '',
    ...(error.command ? {command:String(error.command).slice(0,500)} : {}),
    ...(typeof error.commandExists==='boolean' ? {commandExists:error.commandExists} : {}),
    detail:error.detail || ''};
}

// FFmpeg handles only local files or loopback HTTP. GCS HTTPS stays in Node's SDK.
function parseByteRange(value,size) {
  if (!value) return {start:0,end:size-1,partial:false};
  const match=/^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  let start,end;
  if (!match[1]) {
    const suffix=Number(match[2]); if (!Number.isSafeInteger(suffix) || suffix<=0) return null;
    start=Math.max(0,size-suffix); end=size-1;
  } else {
    start=Number(match[1]); end=match[2] ? Math.min(Number(match[2]),size-1) : size-1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<0 || start>=size || end<start) return null;
  return {start,end,partial:true};
}
async function createVideoInput(sourceFile,metadata,directory,maxLocalBytes=128*1024*1024) {
  const size=Number(metadata.size);
  if (!Number.isSafeInteger(size) || size<=0) throw new Error('video-size-invalid');
  // /tmp uses instance memory. Small files are fully downloaded; large files use range reads.
  if (size<=maxLocalBytes) {
    const local=path.join(directory,'source-video');
    await pipeline(sourceFile.createReadStream(),createWriteStream(local),{signal:AbortSignal.timeout(180000)});
    return {source:local,options:['-protocol_whitelist','file'],mode:'local-file',
      getRangeError:()=>null,getUpstreamError:()=>null,close:async()=>{}};
  }
  const pathname='/media/'+randomUUID();
  const streams=new Set(); let readBytes=0,rangeLimitError=null,lastUpstreamError=null;
  const server=createServer((request,response) => {
    if (request.url!==pathname) { response.writeHead(404); response.end(); return; }
    if (!['GET','HEAD'].includes(request.method)) { response.writeHead(405); response.end(); return; }
    const range=parseByteRange(request.headers.range,size);
    if (!range) { response.writeHead(416,{'Content-Range':'bytes */'+size}); response.end(); return; }
    const headers={'Content-Type':'application/octet-stream','Accept-Ranges':'bytes',
      'Content-Length':range.end-range.start+1,'Connection':'close'};
    if (range.partial) headers['Content-Range']=`bytes ${range.start}-${range.end}/${size}`;
    response.writeHead(range.partial ? 206 : 200,headers);
    if (request.method==='HEAD') { response.end(); return; }
    const stream=sourceFile.createReadStream({start:range.start,end:range.end,validation:false});
    streams.add(stream);
    stream.on('data',chunk=>{
      readBytes+=chunk.length;
      if(readBytes>512*1024*1024&&!rangeLimitError){
        rangeLimitError=invalidUpload('動画の解析量が上限を超えました。MP4に変換してから投稿してください。');
        rangeLimitError.reasonCode='range-limit-exceeded';
        stream.destroy(rangeLimitError);
      }
    });
    stream.on('error',err=>{if(!err?.invalidUpload)lastUpstreamError=err;});
    response.setTimeout(60000,() => response.destroy());
    const dispose=() => { streams.delete(stream); if (!stream.destroyed) stream.destroy(); };
    response.once('close',dispose); request.once('aborted',dispose);
    pipeline(stream,response).catch(err => { if(err&&!err.invalidUpload&&!lastUpstreamError)lastUpstreamError=err; }).finally(dispose);
  });
  server.on('clientError',(_error,socket) => socket.destroy());
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  return {source:`http://127.0.0.1:${server.address().port}${pathname}`,
    options:['-protocol_whitelist','http,tcp','-http_proxy','','-rw_timeout','60000000'],mode:'sdk-range',
    getRangeError:()=>rangeLimitError,getUpstreamError:()=>lastUpstreamError,
    close:async() => {
      for (const stream of streams) stream.destroy();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    }};
}

async function claimJob(file) {
  const token=randomUUID(), now=Date.now();
  const body=JSON.stringify({token,startedAt:now});
  try {
    await file.save(body,{resumable:false,contentType:'application/json',preconditionOpts:{ifGenerationMatch:0}});
    return token;
  } catch(error) { if (Number(error.code)!==412) throw error; }
  const [metadata]=await file.getMetadata();
  if (Date.now()-Date.parse(metadata.updated)<12*60*1000) return null;
  try {
    await file.save(body,{resumable:false,contentType:'application/json',preconditionOpts:{ifGenerationMatch:metadata.generation}});
    return token;
  } catch(error) { if (Number(error.code)===412) return null; throw error; }
}
async function releaseJob(file,token) {
  try {
    const [metadata]=await file.getMetadata(); const [body]=await file.download();
    if (JSON.parse(body.toString()).token===token) await file.delete({ifGenerationMatch:metadata.generation});
  } catch(error) { if (Number(error.code)!==404 && Number(error.code)!==412) logger.warn('thumbnail-lock-cleanup',{code:error.code || 'unknown'}); }
}
function usableVideo(name,metadata) {
  return name.startsWith('videos/') && !name.endsWith('/') &&
    (/^video\//.test(metadata.contentType || '') || /\.(mp4|mov|m4v|webm|mkv|avi|ogv)$/i.test(name));
}
async function generateThumbnail(name,expectedGeneration) {
  const bucket=getStorage().bucket(BUCKET), file=bucket.file(name);
  let metadata;
  try { [metadata]=await file.getMetadata(); }
  catch(error) { if (Number(error.code)===404) return 'missing'; throw error; }
  if (!usableVideo(name,metadata) || String(metadata.generation)!==String(expectedGeneration) ||
      String(metadata.metadata?.thumbUrl || '').trim()) return 'skip';
  const id=jobKey(name,metadata.generation);
  const lock=bucket.file('thumbnail-jobs/locks/'+id+'.json');
  const token=await claimJob(lock);
  if (!token) return 'busy';
  let directory,videoInput,stage='prepare';
  try {
    directory=await mkdtemp(path.join(tmpdir(),'submovie-thumbnail-'));
    // Pin the source generation and let the Storage SDK handle HTTPS/authentication.
    stage='download';
    const sourceFile=bucket.file(name,{generation:String(metadata.generation)});
    videoInput=await createVideoInput(sourceFile,metadata,directory);
    logger.info('thumbnail-input',{name,mode:videoInput.mode});
    stage='probe';
    const format=['-format_whitelist','mov,matroska,webm,avi,flv,mpeg,mpegts,ogg,asf'];
    const probe=await runFFmpeg(['-hide_banner','-nostdin','-threads','1',...videoInput.options,...format,'-i',videoInput.source],true);
    const duration=parseDuration(probe), output=path.join(directory,'frame.jpg');
    stage='extract';
    await runFFmpeg(['-hide_banner','-loglevel','error','-nostdin','-threads','1',
      '-ss',String(frameTime(duration)),...videoInput.options,...format,'-i',videoInput.source,
      '-map','0:v:0','-frames:v','1','-an','-sn','-dn',
      '-vf','scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2',
      '-q:v','3','-threads','1','-y',output]);
    stage='save-image';
    const image=await readFile(output);
    if (!image.length || image.length>2*1024*1024) throw new Error('thumbnail-size-invalid');
    const thumbnail=bucket.file('thumbnails/auto-'+id+'.jpg');
    const downloadToken=randomUUID();
    try {
      await thumbnail.save(image,{resumable:false,preconditionOpts:{ifGenerationMatch:0},metadata:{
        contentType:'image/jpeg',cacheControl:'public,max-age=31536000,immutable',
        metadata:{uploaderUid:metadata.metadata?.uploaderUid || '',firebaseStorageDownloadTokens:downloadToken,
          autoThumbnailSource:name,autoThumbnailGeneration:String(metadata.generation)}
      }});
    } catch(error) { if (Number(error.code)!==412) throw error; }
    const [thumbMetadata]=await thumbnail.getMetadata();
    const savedToken=thumbMetadata.metadata?.firebaseStorageDownloadTokens?.split(',')[0];
    if (!savedToken) throw new Error('thumbnail-token-missing');
    const url='https://firebasestorage.googleapis.com/v0/b/'+encodeURIComponent(BUCKET)+
      '/o/'+encodeURIComponent(thumbnail.name)+'?alt=media&token='+encodeURIComponent(savedToken);
    stage='update-metadata';
    // Re-read + CAS preserve a concurrently selected thumbnail and HLS/interaction metadata.
    for(let retry=0; retry<4; retry++) {
      const [latest]=await file.getMetadata();
      if (String(latest.generation)!==String(expectedGeneration) || String(latest.metadata?.thumbUrl || '').trim()) return 'skip';
      try {
        await file.setMetadata({metadata:{...latest.metadata,thumbUrl:url}},
          {ifGenerationMatch:latest.generation,ifMetagenerationMatch:latest.metageneration});
        return 'created';
      } catch(error) { if (Number(error.code)!==412) throw error; }
    }
    throw new Error('metadata-busy');
  } catch(error) {
    error.thumbnailStage=stage; throw error;
  } finally {
    if (videoInput) await videoInput.close();
    if (directory) await rm(directory,{recursive:true,force:true});
    await releaseJob(lock,token);
  }
}
exports.submovieAutoThumbnail=onObjectFinalized({...options,bucket:BUCKET,retry:false},async event => {
  const object=event.data;
  if (!object?.name?.startsWith('videos/') || String(object.metadata?.thumbUrl || '').trim()) return;
  try {
    const result=await generateThumbnail(object.name,object.generation);
    logger.info('thumbnail-result',{name:object.name,result});
  } catch(error) {
    // Do not log FFmpeg's headers/arguments; a daily job retries missed files.
    logger.error('thumbnail-failed',{name:object.name,...thumbnailErrorDetails(error)});
  }
});
exports.submovieThumbnailBackfill=onSchedule({...options,schedule:'0 3 * * *',timeZone:'Asia/Tokyo',retryCount:0},async () => {
  const bucket=getStorage().bucket(BUCKET), checkpoint=bucket.file('thumbnail-jobs/backfill.json');
  const lock=bucket.file('thumbnail-jobs/backfill-lock.json'), token=await claimJob(lock);
  if (!token) return;
  try {
    let cursor='';
    try { const [data]=await checkpoint.download(); cursor=JSON.parse(data.toString()).cursor || ''; }
    catch(error) { if (Number(error.code)!==404) throw error; }
    const [files,nextQuery]=await bucket.getFiles({prefix:'videos/',startOffset:cursor || 'videos/',maxResults:100,autoPaginate:false});
    const started=Date.now(); let generated=0, scanned=0, created=0, failed=0, completed=true, last=cursor;
    for (const file of files) {
      if (file.name<=cursor) continue;
      if (generated>=5 || Date.now()-started>330000) { completed=false; break; }
      last=file.name; scanned++;
      try {
        const [metadata]=await file.getMetadata();
        if (!usableVideo(file.name,metadata) || String(metadata.metadata?.thumbUrl || '').trim()) continue;
        generated++; // Include failed decodes in the bounded daily budget.
        const result=await generateThumbnail(file.name,metadata.generation);
        if (result==='created') created++;
        logger.info('thumbnail-backfill-result',{name:file.name,result});
      } catch(error) {
        failed++;
        logger.error('thumbnail-backfill-failed',{name:file.name,...thumbnailErrorDetails(error)});
      }
    }
    const nextCursor=completed && !nextQuery?.pageToken ? '' : last;
    await checkpoint.save(JSON.stringify({cursor:nextCursor,updatedAt:new Date().toISOString()}),{resumable:false,contentType:'application/json'});
    logger.info('thumbnail-backfill',{scanned,attempted:generated,created,failed,more:!!nextCursor});
    if (failed) throw new Error('thumbnail-backfill-failed: '+failed+' video(s). See thumbnail-backfill-failed logs.');
  } finally { await releaseJob(lock,token); }
});
// Internal helpers are not Firebase exports; unit tests load them via a VM fixture.

async function needsMp4Faststart(filePath) {
  const handle=await open(filePath,'r');
  try {
    const {size:fileSize}=await handle.stat();
    if (!Number.isSafeInteger(fileSize) || fileSize<16) return false;
    const header=Buffer.alloc(16);
    let offset=0,seenFtyp=false,seenMdat=false,seenMoov=false,moovAfterMdat=false;
    for (let boxes=0; boxes<64 && offset+8<=fileSize; boxes++) {
      const {bytesRead}=await handle.read(header,0,Math.min(16,fileSize-offset),offset);
      if (bytesRead<8) break;
      let boxSize=header.readUInt32BE(0);
      const type=header.subarray(4,8).toString('ascii');
      let headerSize=8;
      if (boxSize===1) {
        if (bytesRead<16) return false;
        const extended=header.readBigUInt64BE(8);
        if (extended>BigInt(Number.MAX_SAFE_INTEGER)) return false;
        boxSize=Number(extended);
        headerSize=16;
      } else if (boxSize===0) {
        boxSize=fileSize-offset;
      }
      if (!/^[\x20-\x7e]{4}$/.test(type) || boxSize<headerSize || offset+boxSize>fileSize) return false;
      if (boxes===0) {
        if (type!=='ftyp') return false;
        seenFtyp=true;
      }
      if (type==='moof') return false;
      if (type==='mdat') seenMdat=true;
      if (type==='moov') {
        seenMoov=true;
        if (seenMdat) moovAfterMdat=true;
        break;
      }
      offset+=boxSize;
    }
    return seenFtyp && seenMoov && seenMdat && moovAfterMdat;
  } finally {
    await handle.close();
  }
}

function isMp4Probe(contentType,probe) {
  if (contentType!=='video/mp4') return false;
  const formats=String(probe?.format?.format_name||'').toLowerCase().split(',');
  return formats.includes('mp4') || formats.includes('mov');
}

async function tryFaststartMp4(sourcePath,outputPath,sourceSize,expectedDuration,formatArgs) {
  await runMediaTool(ffmpeg,['-hide_banner','-loglevel','error','-nostdin',
    '-protocol_whitelist','file',...formatArgs,'-i',sourcePath,
    '-map','0:V:0','-map','0:a?','-sn','-dn','-c','copy',
    '-movflags','+faststart','-f','mp4','-y',outputPath],180000);
  const outInfo=await stat(outputPath);
  if (!outInfo.isFile() || outInfo.size<=0 || outInfo.size>MAX_VIDEO_BYTES ||
      outInfo.size<Math.floor(sourceSize*0.5) || outInfo.size>Math.ceil(sourceSize*1.1)+2*1024*1024) {
    throw new Error('faststart-size-unexpected');
  }
  if (await needsMp4Faststart(outputPath)) throw new Error('faststart-moov-not-leading');
  const verifyText=await runMediaTool(ffprobe,['-v','error','-protocol_whitelist','file',...formatArgs,
    '-probesize','33554432','-analyzeduration','10000000','-show_entries',
    'format=duration,format_name:stream=codec_type,codec_name,width,height,duration:stream_disposition=attached_pic',
    '-of','json',outputPath]);
  let verifyProbe;
  try { verifyProbe=JSON.parse(verifyText.stdout); } catch { throw new Error('faststart-probe-invalid'); }
  const verified=validateProbe(verifyProbe);
  if (Math.abs(verified.duration-expectedDuration)>2) throw new Error('faststart-duration-mismatch');
  return outInfo.size;
}

// Private upload inspection. Only the Admin SDK can publish to videos/.
async function inspectPrivateUpload(name,generation) {
  const bucket=getStorage().bucket(BUCKET),stageFile=bucket.file(name,{generation:String(generation)});
  const [metadata]=await stageFile.getMetadata();
  const ticketId=metadata.metadata?.uploadTicketId;
  if(typeof ticketId!=='string'||!/^[A-Za-z0-9_-]{1,300}$/.test(ticketId)) {
    logger.warn('upload-validation-no-ticket',{name});return 'ignored';
  }
  const database=getFirestore(),ticketRef=database.doc('videoUploadTickets/'+ticketId),lease=randomUUID();
  let ticket,attemptNumber=0,exhaustedFailure=null;
  const acquired=await database.runTransaction(async tx=>{
    const snapshot=await tx.get(ticketRef);if(!snapshot.exists)return false;
    ticket=snapshot.data();
    if(ticket.status==='ready'||ticket.status==='rejected')return false;
    if(!ticket.active||ticket.policyVersion!==POLICY_VERSION||ticket.objectName!==name||
       ticket.bucket!==BUCKET||metadata.metadata?.uploaderUid!==ticket.uid||
       Number(metadata.size)!==ticket.size||metadata.contentType!==ticket.contentType||
       !name.startsWith('video-uploads/'+ticket.uid+'/')||
       !/^videos\/[A-Za-z0-9-]+(?:_|\.[a-z0-9]+$)/.test(ticket.publishedObjectName||''))return false;
    const now=Date.now();
    if(ticket.status==='validating'&&Number(ticket.validationLeaseUntil)>now)return 'busy';
    const attempts=Number(ticket.validationAttempts)||0;
    if(attempts>=3){
      const hadFreshFailure=ticket.lastFailure&&Number(ticket.lastFailure.attempt)>=attempts;
      exhaustedFailure=hadFreshFailure?ticket.lastFailure:{
        stage:ticket.lastFailure?.stage||'unknown',
        reason:'worker-interrupted-or-timeout',
        code:'LEASE_EXPIRED_NO_CATCH',
        httpStatus:null,
        signal:'',
        attempt:attempts,
        at:now
      };
      tx.update(ticketRef,{
        status:'rejected',
        active:false,
        rejectionMessage:'動画の検査を完了できませんでした。形式や通信を確認して、もう一度投稿してください。',
        rejectionCode:'validation-attempts-exhausted',
        rejectionStage:exhaustedFailure.stage||'unknown',
        lastFailure:exhaustedFailure
      });
      return 'exhausted';
    }
    attemptNumber=attempts+1;
    tx.update(ticketRef,{status:'validating',validationAttempts:attemptNumber,validationLease:lease,validationLeaseUntil:now+VALIDATION_LEASE_MS});
    return true;
  });
  if(acquired==='exhausted'){
    logger.error('upload-validation-exhausted',{name,ticketId,size:ticket?.size||0,attempts:Number(ticket?.validationAttempts)||0,lastFailure:exhaustedFailure});
    await stageFile.delete({ifGenerationMatch:String(generation)}).catch(()=>{});
    return 'rejected';
  }
  if(acquired==='busy')throw new Error('validation-busy');
  if(!acquired)return 'skip';
  let directory,input,stage='validate-size',inputMode='';
  const startedAt=Date.now();
  const finish=async fields=>database.runTransaction(async tx=>{
    const current=await tx.get(ticketRef);
    if(!current.exists||current.data().validationLease!==lease)return false;
    tx.update(ticketRef,{...fields,validationLease:'',validationLeaseUntil:0});return true;
  });
  try {
    if(!Number.isSafeInteger(ticket.size)||ticket.size<=0||ticket.size>MAX_VIDEO_BYTES)throw invalidUpload('動画は1本256GB以下にしてください。');
    // Copy metadata only after validation; never copy client-supplied download tokens or HLS URLs.
    stage='validate-details';
    const raw=metadata.metadata||{};
    const allowed={};for(const key of ['interactionSettingsVersion','title','desc','category','thumbUrl','mutedCommentWords','danmakuEnabled','commentsEnabled','dislikesEnabled','visibility'])if(raw[key]!==undefined)allowed[key]=raw[key];
    const details=cleanDetails(allowed,true);
    stage='validate-thumbnail';
    await validateThumbnail(bucket,ticket.uid,details.thumbUrl||'');
    stage='download';
    directory=await mkdtemp(path.join(tmpdir(),'submovie-inspect-'));
    const maxLocalBytes=ticket.contentType==='video/mp4'&&ticket.size<=FASTSTART_MAX_BYTES?FASTSTART_MAX_BYTES:128*1024*1024;
    input=await createVideoInput(stageFile,metadata,directory,maxLocalBytes);
    inputMode=input.mode;
    stage='probe';
    const format=['-format_whitelist','mov,matroska,webm,avi,flv,mpeg,mpegts,ogg,asf'];
    const probeText=await runMediaTool(ffprobe,['-v','error',...input.options,...format,
      '-probesize','33554432','-analyzeduration','10000000','-show_entries',
      'format=duration,format_name:stream=codec_type,codec_name,width,height,duration:stream_disposition=attached_pic',
      '-of','json',input.source]);
    let probe;try{probe=JSON.parse(probeText.stdout);}catch{throw invalidUpload('動画の形式を確認できませんでした。');}
    const info=validateProbe(probe);
    stage='extract';
    const preview=path.join(directory,'verified-frame.jpg');
    await runMediaTool(ffmpeg,['-hide_banner','-loglevel','error','-nostdin',...input.options,...format,
      '-probesize','33554432','-analyzeduration','10000000','-threads','1','-i',input.source,
      '-map','0:V:0','-frames:v','1','-an','-sn','-dn',
      '-vf','scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2',
      '-threads','1','-y',preview]);
    const image=await readFile(preview);if(!image.length||image.length>2*1024*1024)throw invalidUpload('動画の映像を確認できませんでした。');
    stage='faststart';
    let faststartPath='';
    if(input.mode==='local-file'&&ticket.size<=FASTSTART_MAX_BYTES&&isMp4Probe(ticket.contentType,probe)) {
      const elapsedBeforeFaststart=Date.now()-startedAt;
      if(elapsedBeforeFaststart>FASTSTART_BUDGET_MS) {
        logger.warn('upload-faststart-skipped-budget',{name,ticketId,size:ticket.size,elapsedMs:elapsedBeforeFaststart});
      } else {
        try {
          if(await needsMp4Faststart(input.source)) {
            const candidate=path.join(directory,'faststart.mp4');
            const outBytes=await tryFaststartMp4(input.source,candidate,ticket.size,info.duration,format);
            faststartPath=candidate;
            await rm(input.source,{force:true}).catch(()=>{});
            logger.info('upload-faststart-applied',{name,ticketId,sourceBytes:ticket.size,outputBytes:outBytes,elapsedMs:Date.now()-startedAt});
          }
        } catch(error) {
          await rm(path.join(directory,'faststart.mp4'),{force:true}).catch(()=>{});
          logger.warn('upload-faststart-fallback',{name,ticketId,size:ticket.size,reason:error.message||'unknown',code:error.ffmpegCode??error.code??'',signal:error.ffmpegSignal||'',...(error.command?{command:String(error.command).slice(0,500)}:{}),...(typeof error.commandExists==='boolean'?{commandExists:error.commandExists}:{}),elapsedMs:error.elapsedMs??null,detail:error.detail||''});
        }
      }
    }
    stage='profile';
    const profile=await database.doc('users/'+ticket.uid).get();
    const author=String(profile.data()?.channelName||'ユーザー').slice(0,200);
    const current=await ticketRef.get();
    if(!current.exists||!current.data().active||current.data().validationLease!==lease)return 'cancelled';
    const visibility=details.visibility||'public';
    const claimedLink=await claimVideoLink(database,{
      preferredShortId:current.data().shortId||ticket.shortId||'',
      fullPath:ticket.publishedObjectName,
      visibility,
      uploaderUid:ticket.uid
    });
    let publishedShortId=claimedLink.shortId;
    const finalMetadata={...details,visibility,shortId:publishedShortId,uploaderUid:ticket.uid,uploaderName:author,uploadTicketId:ticketId,
      uploadValidation:'ready',validatedDuration:String(info.duration),validatedPolicyVersion:String(POLICY_VERSION),firebaseStorageDownloadTokens:randomUUID()};
    stage='publish';
    const destination=bucket.file(ticket.publishedObjectName);
    const publishCopy=()=>stageFile.copy(destination,{preconditionOpts:{ifGenerationMatch:0},
      contentType:ticket.contentType,cacheControl:'public,max-age=3600',metadata:finalMetadata
    });
    const publishFaststart=async()=>{
      try {
        await bucket.upload(faststartPath,{destination:ticket.publishedObjectName,
          resumable:ticket.size>8*1024*1024,preconditionOpts:{ifGenerationMatch:0},
          metadata:{contentType:ticket.contentType,cacheControl:'public,max-age=3600',metadata:finalMetadata}
        });
      } catch(error) {
        if(Number(error.code)===412)throw error;
        logger.warn('upload-faststart-upload-fallback',{name,ticketId,code:error.code||'',httpStatus:extractHttpStatus(error),reason:error.message||'unknown'});
        await publishCopy();
      }
    };
    try {
      if(faststartPath) await publishFaststart();
      else await publishCopy();
    } catch(error) {
      if(Number(error.code)!==412) {
        if(claimedLink.created) {
          await database.runTransaction(async tx=>{
            const ref=database.doc('videoLinks/'+publishedShortId);
            const snap=await tx.get(ref);
            if(snap.exists&&snap.data()?.fullPath===ticket.publishedObjectName)tx.delete(ref);
          }).catch(()=>{});
        }
        throw error;
      }
      const [existing]=await destination.getMetadata();
      if(existing.metadata?.uploadTicketId!==ticketId||existing.metadata?.uploadValidation!=='ready')throw new Error('publication-conflict');
      if(isValidShortId(existing.metadata?.shortId)&&existing.metadata.shortId!==publishedShortId) {
        if(claimedLink.created) {
          await database.runTransaction(async tx=>{
            const ref=database.doc('videoLinks/'+publishedShortId);
            const snap=await tx.get(ref);
            if(snap.exists&&snap.data()?.fullPath===ticket.publishedObjectName)tx.delete(ref);
          }).catch(()=>{});
        }
        publishedShortId=existing.metadata.shortId;
        await claimVideoLink(database,{preferredShortId:publishedShortId,fullPath:ticket.publishedObjectName,visibility,uploaderUid:ticket.uid});
      }
    }
    stage='finalize';
    await finish({status:'ready',shortId:publishedShortId,durationSeconds:info.duration,publishedAt:FieldValue.serverTimestamp(),lastFailure:FieldValue.delete()});
    await database.doc('videoUploadSessions/'+ticketId).delete().catch(()=>{});
    // Generation pinning prevents deletion of any replacement object.
    await stageFile.delete({ifGenerationMatch:String(generation)}).catch(error=>{if(Number(error.code)!==404)logger.warn('upload-stage-cleanup',{code:error.code||''});});
    return 'ready';
  } catch(error) {
    const rangeError=input?.getRangeError?.();
    const effectiveError=rangeError||error;
    const upstreamError=input?.getUpstreamError?.()||null;
    const rejected=!!effectiveError.invalidUpload||['media-decode-failed','media-tool-timeout','media-tool-crashed','media-tool-output-too-large'].includes(effectiveError.message);
    const {publicFailure,serverDetails}=classifyInspectionFailure(effectiveError,stage,attemptNumber,upstreamError);
    if(rejected) {
      await finish({
        status:'rejected',
        active:false,
        rejectionMessage:effectiveError.invalidUpload?effectiveError.message:'動画を安全に読み取れませんでした。MP4などに変換してから投稿してください。',
        rejectionCode:publicFailure.reason,
        rejectionStage:publicFailure.stage,
        lastFailure:publicFailure
      });
      await database.doc('videoUploadSessions/'+ticketId).delete().catch(()=>{});
      await stageFile.delete({ifGenerationMatch:String(generation)}).catch(()=>{});
      logger.warn('upload-rejected',{name,ticketId,size:ticket?.size||0,mode:inputMode,totalElapsedMs:Date.now()-startedAt,...serverDetails});
      return 'rejected';
    }
    await finish({status:'uploading',lastFailure:publicFailure});
    logger.error('upload-inspection-retry',{name,ticketId,size:ticket?.size||0,mode:inputMode,totalElapsedMs:Date.now()-startedAt,...serverDetails});
    throw effectiveError;
  } finally {
    if(input)await input.close();
    if(directory)await rm(directory,{recursive:true,force:true});
  }
}
exports.submovieValidateUpload=onObjectFinalized({...validateOptions,bucket:BUCKET,retry:true},async event=>{
 const object=event.data;if(!object?.name?.startsWith('video-uploads/'))return;
 await inspectPrivateUpload(object.name,object.generation);
});
