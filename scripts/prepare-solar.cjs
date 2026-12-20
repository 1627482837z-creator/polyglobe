// Offline asset preparation only. See docs/solar-s2.md for source URLs.
const fs=require('node:fs'), path=require('node:path'), sharp=require('sharp');
const {createHash}=require('node:crypto');
function input(filename, sha) {
  const data=fs.readFileSync(filename);
  if(createHash('sha256').update(data).digest('hex')!==sha) throw Error('Unexpected source: '+filename);
  return data;
}
const target=name=>path.resolve(__dirname,'../client/src/'+name+'.webp');
(async()=>{
  const hmi=input(process.argv[2],'afbe3dc9be009a36be65bc0a6ba80e95414d05f58dcf403d0c1dcf9b8baaf1aa');
  const aia=input(process.argv[3],'84cc02ab4135310161c3eff5f01da33a2e36fff529e12f60f646f02e7c383a7e');
  const viirs=input(process.argv[4],'3fbc8aae3529dc1ebfcf3aa9361bd3dfc11d19950a6af6d8ed2df61bd8b0134d');
  for (const size of [1024,512]) {
    await sharp(hmi).resize(size).webp({quality:94,effort:6}).toFile(target('sdo-hmi-2014-'+size));
  }
  await sharp(aia).resize(640).webp({quality:88,effort:6}).toFile(target('sdo-aia171-2012'));
  // Same transfer function, longitude offset and south-first rows as the 2K mask.
  const width=4096,height=width/2;
  const raw=await sharp(viirs).resize(width,height).greyscale().raw().toBuffer();
  const pixels=Buffer.alloc(raw.length);
  const lut=Uint8Array.from({length:256},(_,i)=>Math.round(255*Math.pow(Math.max(0,(i-2)/253),.68)));
  for(let y=0;y<height;y++) for(let x=0;x<width;x++)
    pixels[(height-1-y)*width+x]=lut[raw[y*width+(x+width/4)%width]];
  await sharp(pixels,{raw:{width,height,channels:1}}).webp({quality:92,effort:6}).toFile(target('viirs-2016-4k'));
})().catch(error=>{ console.error(error); process.exitCode=1; });
