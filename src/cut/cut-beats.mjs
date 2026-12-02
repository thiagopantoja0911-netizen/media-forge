// Beat detection for MediaForge Cortes (moved from the retired 3D editor).
// Onset-autocorrelation tempo estimate; decoding uses the bundled ffmpeg.
import { spawn } from "node:child_process";
import { mediaBinaries } from "./cut-media-tools.mjs";

const FFT_SIZE=1024,HOP_SIZE=256,MIN_BPM=60,MAX_BPM=180;
const failure=(code,message)=>Object.assign(new Error(message),{code,status:422});

function fft(real,imag){
  const n=real.length;
  for(let i=1,j=0;i<n;i++){
    let bit=n>>1;
    for(;j&bit;bit>>=1)j^=bit;
    j^=bit;
    if(i<j){
      [real[i],real[j]]=[real[j],real[i]];
      [imag[i],imag[j]]=[imag[j],imag[i]];
    }
  }
  for(let length=2;length<=n;length<<=1){
    const angle=-2*Math.PI/length,stepR=Math.cos(angle),stepI=Math.sin(angle);
    for(let offset=0;offset<n;offset+=length){
      let wr=1,wi=0;
      for(let j=0;j<length/2;j++){
        const even=offset+j,odd=even+length/2;
        const vr=real[odd]*wr-imag[odd]*wi,vi=real[odd]*wi+imag[odd]*wr;
        const ur=real[even],ui=imag[even];
        real[even]=ur+vr;imag[even]=ui+vi;
        real[odd]=ur-vr;imag[odd]=ui-vi;
        const next=wr*stepR-wi*stepI;
        wi=wr*stepI+wi*stepR;wr=next;
      }
    }
  }
}

export function analyzePcmForBeats(samples,sampleRate=22050){
  if(!samples||!Number.isInteger(samples.length)||!Number.isFinite(sampleRate)||sampleRate<8000)
    throw failure("BEAT_AUDIO_INVALID","Áudio decodificado inválido.");
  if(samples.length<sampleRate*4)
    throw failure("BEAT_AUDIO_TOO_SHORT","A música precisa ter pelo menos quatro segundos para detectar o BPM.");
  let square=0;
  for(let i=0;i<samples.length;i++){const v=Number(samples[i])||0;square+=v*v;}
  const rms=Math.sqrt(square/samples.length);
  if(rms<.00015)throw failure("BEAT_AUDIO_SILENT","A faixa está silenciosa ou com volume muito baixo.");

  const frameCount=Math.floor((samples.length-FFT_SIZE)/HOP_SIZE)+1;
  if(frameCount<64)throw failure("BEAT_AUDIO_TOO_SHORT","Não há áudio suficiente para analisar o ritmo.");
  const real=new Float64Array(FFT_SIZE),imag=new Float64Array(FFT_SIZE);
  const previous=new Float64Array(FFT_SIZE/2+1),flux=new Float64Array(frameCount);
  const window=Float64Array.from({length:FFT_SIZE},(_,i)=>.5-.5*Math.cos(2*Math.PI*i/(FFT_SIZE-1)));
  for(let frame=0;frame<frameCount;frame++){
    const start=frame*HOP_SIZE;
    for(let i=0;i<FFT_SIZE;i++){real[i]=(Number(samples[start+i])||0)*window[i];imag[i]=0;}
    fft(real,imag);
    let novelty=0;
    for(let bin=2;bin<FFT_SIZE/2;bin++){
      const magnitude=Math.hypot(real[bin],imag[bin]);
      if(magnitude>previous[bin])novelty+=magnitude-previous[bin];
      previous[bin]=magnitude;
    }
    flux[frame]=novelty;
  }
  let mean=0;
  for(let i=0;i<frameCount;i++)mean+=flux[i];
  mean/=frameCount;
  const onset=new Float64Array(frameCount);
  let energy=0;
  for(let i=0;i<frameCount;i++){
    const smooth=(flux[Math.max(0,i-1)]+2*flux[i]+flux[Math.min(frameCount-1,i+1)])/4;
    const value=Math.max(0,smooth-mean*.72);
    onset[i]=value;energy+=value*value;
  }
  if(energy<1e-8)throw failure("BEAT_ANALYSIS_UNCLEAR","Não foi possível identificar ataques rítmicos claros nesta faixa.");

  const framesPerSecond=sampleRate/HOP_SIZE;
  const minLag=Math.max(2,Math.floor(framesPerSecond*60/MAX_BPM));
  const maxLag=Math.min(Math.ceil(framesPerSecond*60/MIN_BPM),Math.floor((frameCount-1)/3));
  const correlations=new Float64Array(maxLag*3+1);
  for(let lag=1;lag<correlations.length;lag++){
    let sum=0;
    for(let i=lag;i<frameCount;i++)sum+=onset[i]*onset[i-lag];
    correlations[lag]=sum/energy;
  }
  let bestLag=0,bestScore=-1,bestCorrelation=0;
  for(let lag=minLag;lag<=maxLag;lag++){
    const correlation=correlations[lag];
    const harmonic=correlations[lag*2]*.35+correlations[lag*3]*.15;
    const bpm=60*framesPerSecond/lag;
    const score=(correlation+harmonic)*(1-Math.abs(Math.log2(bpm/120))*.001);
    if(score>bestScore+1e-10||(Math.abs(score-bestScore)<=1e-10&&Math.abs(bpm-120)<Math.abs(60*framesPerSecond/bestLag-120))){
      bestLag=lag;bestScore=score;bestCorrelation=correlation;
    }
  }
  if(!bestLag||bestCorrelation<.035)
    throw failure("BEAT_ANALYSIS_UNCLEAR","A análise não encontrou uma pulsação estável entre 60 e 180 BPM.");

  let phase=0,phaseScore=-1;
  for(let offset=0;offset<bestLag;offset++){
    let score=0,count=0;
    for(let i=offset;i<frameCount;i+=bestLag){score+=onset[i];count++;}
    score/=Math.max(1,count);
    if(score>phaseScore){phaseScore=score;phase=offset;}
  }
  const intervalSeconds=bestLag*HOP_SIZE/sampleRate;
  const beatTimes=[];
  for(let frame=phase;frame<frameCount;frame+=bestLag)
    beatTimes.push(Number((frame*HOP_SIZE/sampleRate).toFixed(4)));
  if(beatTimes.length<4)
    throw failure("BEAT_ANALYSIS_UNCLEAR","Foram encontrados poucos pulsos para sincronizar a timeline.");
  return {
    bpm:Number((60/intervalSeconds).toFixed(2)),
    confidence:Number(Math.max(0,Math.min(1,bestCorrelation)).toFixed(3)),
    beatIntervalSeconds:Number(intervalSeconds.toFixed(5)),
    firstBeatSeconds:beatTimes[0],
    beatTimes,
    durationSeconds:Number((samples.length/sampleRate).toFixed(3)),
    sampleRate
  };
}


// Decodes up to maxSeconds of a media file to mono float PCM.
export function decodeFileToPcm(path, { sampleRate = 22050, start = 0, maxSeconds = 300, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const bin = mediaBinaries().ffmpegPath;
    if (!bin) return reject(failure("BEAT_DECODER_UNAVAILABLE", "FFmpeg não está disponível no servidor."));
    const child = spawn(bin, ["-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "1", "-ss", String(start), "-t", String(maxSeconds),
      "-i", path, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", String(sampleRate), "-f", "f32le", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks = []; let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", c => chunks.push(c));
    child.stderr.on("data", c => { err = (err + c).slice(-2000); });
    child.on("error", e => { clearTimeout(timer); reject(e); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) return reject(failure("BEAT_DECODE_FAILED", err.trim() || "FFmpeg não conseguiu decodificar o áudio."));
      const raw = Buffer.concat(chunks);
      const out = new Float32Array(Math.floor(raw.length / 4));
      for (let i = 0; i < out.length; i++) out[i] = raw.readFloatLE(i * 4);
      resolve(out);
    });
  });
}

export async function detectBeats(path, opts = {}) {
  const pcm = await decodeFileToPcm(path, { sampleRate: 22050, ...opts });
  return analyzePcmForBeats(pcm, 22050);
}
